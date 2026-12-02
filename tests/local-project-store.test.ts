import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { LocalProjectStore } from '../services/api/src/domain.ts';
import { createHeroBlock, M0Error } from '@design-workbench/m0-contract';

const command = (key = 'insert-test') => ({ projectId: 'project-m0', expectedDraftVersion: 0, idempotencyKey: key, action: 'apply_ops' as const, payload: { operations: [{ op: 'insert_block' as const, pageId: 'page-home', parentBlockId: null, slot: 'content', beforeBlockId: null, block: createHeroBlock() }] } });
const setup = () => mkdtempSync(join(tmpdir(), 'manifest-store-test-'));

test('le brouillon et le reçu survivent à la création d’une nouvelle instance', () => {
  const dir = setup();
  try {
    const first = new LocalProjectStore(dir).commit(command());
    const reopened = new LocalProjectStore(dir);
    assert.equal(reopened.read('project-m0').draftVersion, 1);
    assert.deepEqual(reopened.commit(command()), first);
    assert.equal(reopened.read('project-m0').draftVersion, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deux instances ne peuvent pas écraser la même version', () => {
  const dir = setup();
  try {
    const one = new LocalProjectStore(dir), two = new LocalProjectStore(dir);
    one.commit(command('one'));
    assert.throws(() => two.commit(command('two')), (error: unknown) => error instanceof M0Error && error.code === 'VERSION_CONFLICT');
    assert.equal(two.read('project-m0').draftVersion, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('un fichier corrompu est conservé et ne devient jamais un projet vide', () => {
  const dir = setup();
  try {
    const file = join(dir, 'project-m0.json');
    writeFileSync(file, '{invalid');
    assert.throws(() => new LocalProjectStore(dir), /illisible/);
    assert.equal(readFileSync(file, 'utf8'), '{invalid');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('un verrou existant refuse toute écriture sans le supprimer', () => {
  const dir = setup();
  try {
    const store = new LocalProjectStore(dir), lock = join(dir, 'project-m0.lock');
    writeFileSync(lock, 'autre processus');
    assert.throws(() => store.commit(command()), /occupé ou verrouillé/);
    assert.equal(readFileSync(lock, 'utf8'), 'autre processus');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('la disparition du brouillon ne provoque pas de réinitialisation silencieuse', () => {
  const dir = setup();
  try {
    const store = new LocalProjectStore(dir);
    store.commit(command());
    renameSync(join(dir, 'project-m0.json'), join(dir, 'saved-copy.json'));
    assert.throws(() => store.read('project-m0'), /disparu/);
    assert.throws(() => store.commit(command('second')), /disparu/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('la disparition du brouillon reste détectée après redémarrage', () => {
  const dir = setup();
  try {
    new LocalProjectStore(dir).commit(command());
    renameSync(join(dir, 'project-m0.json'), join(dir, 'saved-copy.json'));
    assert.throws(() => new LocalProjectStore(dir), /disparu/);
    assert.ok(readFileSync(join(dir, 'saved-copy.json'), 'utf8'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('une lecture concurrente pendant la première écriture signale le verrou, pas une disparition', () => {
  const dir = setup();
  try {
    let checked = false;
    const writer = new LocalProjectStore(dir, (from, to) => {
      assert.throws(() => new LocalProjectStore(dir), /occupé ou verrouillé/);
      checked = true;
      renameSync(from, to);
    });
    writer.commit(command());
    assert.equal(checked, true);
    assert.equal(new LocalProjectStore(dir).read('project-m0').draftVersion, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('un échec observé de première écriture laisse une nouvelle initialisation possible', () => {
  const dir = setup();
  try {
    const writer = new LocalProjectStore(dir, () => { throw new Error('erreur disque simulée'); });
    assert.throws(() => writer.commit(command()), /erreur disque simulée/);
    const retry = new LocalProjectStore(dir);
    assert.equal(retry.read('project-m0').draftVersion, 0);
    assert.equal(retry.commit(command()).draftVersion, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('un fichier trop volumineux est refusé avant lecture et conservé', () => {
  const dir = setup();
  try {
    const file = join(dir, 'project-m0.json');
    writeFileSync(file, 'x'.repeat(8 * 1024 * 1024 + 1));
    assert.throws(() => new LocalProjectStore(dir), /trop volumineux/);
    assert.equal(readFileSync(file).length, 8 * 1024 * 1024 + 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deux processus concurrents ne valident pas la même version', async () => {
  const dir = setup();
  try {
    const moduleUrl = pathToFileURL(join(process.cwd(), 'services/api/src/domain.ts')).href;
    const payload = JSON.stringify(command());
    const program = `import {LocalProjectStore} from ${JSON.stringify(moduleUrl)}; const store = new LocalProjectStore(process.argv[1]); process.stdout.write('ready\\n'); process.stdin.once('data', () => { try { store.commit(JSON.parse(process.argv[2])); process.stdout.write('ok\\n'); } catch (e) { process.stdout.write('rejected\\n'); } });`;
    const run = (key: string) => {
      const request = JSON.stringify({ ...JSON.parse(payload), idempotencyKey: key });
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', program, dir, request], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '', errors = '';
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (data) => { output += data.toString(); if (output.includes('ready\n')) resolve(); });
        child.stderr.on('data', (data) => { errors += data.toString(); });
        child.on('error', reject);
        child.on('exit', (code) => { if (!output.includes('ready\n')) reject(new Error(`Processus interrompu : ${code} ${errors}`)); });
      });
      const done = new Promise<string>((resolve, reject) => { child.on('error', reject); child.on('close', (code) => code === 0 ? resolve(output) : reject(new Error(`Processus en échec : ${code} ${errors}`))); });
      return { child, ready, done };
    };
    const one = run('parallel-one'), two = run('parallel-two');
    await Promise.all([one.ready, two.ready]);
    one.child.stdin.end('go'); two.child.stdin.end('go');
    const results = await Promise.all([one.done, two.done]);
    assert.equal(results.filter((output) => output.includes('ok\n')).length, 1);
    assert.equal(results.filter((output) => output.includes('rejected\n')).length, 1);
    assert.equal(new LocalProjectStore(dir).read('project-m0').draftVersion, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
