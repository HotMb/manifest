import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
