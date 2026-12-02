import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import schema from '../../../docs/spec/contracts/domain.schema.json' with { type: 'json' };
import { M0Error, applyOperations, initialProject, stableStringify, validateCommand, validateSnapshot } from '@design-workbench/m0-contract';
import type { M0Project, M0CommandResult } from '@design-workbench/m0-contract';

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addKeyword({
  keyword: 'maxUtf8Bytes',
  type: 'object',
  schemaType: 'number',
  errors: false,
  validate: (limit: number, value: unknown) => {
    try { return new TextEncoder().encode(JSON.stringify(value)).byteLength <= limit; }
    catch { return false; }
  },
});
const snapshotSchema = ajv.compile({ ...schema, $ref: '#/$defs/Snapshot' });
const commandSchema = ajv.compile({ ...schema, $id: `${schema.$id}/command`, $ref: '#/$defs/Command' });
const sha256 = (value: unknown) => createHash('sha256').update(stableStringify(value)).digest('hex');

/** Single local principal / in-memory prototype. Not durable storage or production identity. */
export class MemoryProjectStore {
  protected project: M0Project;
  protected receipts = new Map<string, { requestHash: string; result: M0CommandResult }>();

  constructor(seed: M0Project = initialProject()) {
    validateSnapshot(seed.snapshot);
    if (!snapshotSchema(seed.snapshot)) throw new M0Error('INVALID_INPUT', 'Snapshot incompatible avec le contrat canonique.');
    this.project = { ...structuredClone(seed), contentHash: sha256(seed.snapshot) };
  }

  read(projectId: string): M0Project {
    if (projectId !== this.project.projectId) throw new M0Error('NOT_FOUND', 'Projet inaccessible.');
    return structuredClone(this.project);
  }

  /** No await/IO between CAS and assignment: atomic in this one-process prototype. */
  commit(command: unknown): M0CommandResult {
    validateCommand(command);
    if (!commandSchema(command)) throw new M0Error('INVALID_INPUT', 'Commande incompatible avec le contrat canonique.');
    this.read(command.projectId); // Authorization scope precedes replay lookup.
    const requestHash = sha256(command);
    const previous = this.receipts.get(command.idempotencyKey);
    if (previous) {
      if (previous.requestHash !== requestHash) throw new M0Error('IDEMPOTENCY_CONFLICT', 'Cette clé a déjà été utilisée pour une autre commande.');
      return structuredClone(previous.result);
    }
    if (command.expectedDraftVersion !== this.project.draftVersion) throw new M0Error('VERSION_CONFLICT', 'Le brouillon a changé. Rechargez le projet avant de réessayer.');
    // Keep all receipts for this process. A full store refuses new work, never evicts replay safety.
    if (this.receipts.size >= 1000) throw new M0Error('RATE_LIMITED', 'Limite du prototype atteinte. Les reçus ne sont pas supprimés silencieusement.');
    // Isoler la copie à cette frontière aussi : un helper remplacé ultérieurement
    // ne doit jamais recevoir le snapshot autoritatif mutable.
    const nextSnapshot = applyOperations(structuredClone(this.project.snapshot), command.payload.operations);
    if (!snapshotSchema(nextSnapshot)) throw new M0Error('INVALID_INPUT', 'Résultat incompatible avec le contrat canonique.');
    const contentHash = sha256(nextSnapshot);
    const next: M0Project = {
      projectId: this.project.projectId,
      draftVersion: this.project.draftVersion + (contentHash === this.project.contentHash ? 0 : 1),
      contentHash,
      snapshot: nextSnapshot,
    };
    const result: M0CommandResult = { ...next, revisionId: null, receiptId: `receipt-${randomUUID()}` };
    this.project = structuredClone(next);
    this.receipts.set(command.idempotencyKey, { requestHash, result: structuredClone(result) });
    return structuredClone(result);
  }
}

/** Local single-project store. A lock serializes separate MCP processes; a
 * leftover lock after a crash requires explicit recovery, never silent deletion. */
export class LocalProjectStore extends MemoryProjectStore {
  private static readonly maxBytes = 8 * 1024 * 1024;
  private readonly file: string;
  private readonly lock: string;
  private readonly initialized: string;
  private observedFile = false;
  private ownsLock = false;
  constructor(directory: string, private readonly renameFile: typeof renameSync = renameSync) {
    super();
    if (!directory) throw new Error('Répertoire de stockage Manifest absent.');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, 'project-m0.json');
    this.lock = join(directory, 'project-m0.lock');
    this.initialized = join(directory, 'project-m0.initialized');
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) {
      if (!this.ownsLock && existsSync(this.lock) && existsSync(this.initialized)) throw new Error('Stockage Manifest occupé ou verrouillé : réessayer après vérification.');
      if (this.observedFile || existsSync(this.initialized)) throw new Error('Brouillon local disparu : aucune réinitialisation automatique.');
      this.project = initialProject(); this.receipts.clear(); return;
    }
    this.observedFile = true;
    const stat = lstatSync(this.file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LocalProjectStore.maxBytes) throw new Error('Brouillon local invalide ou trop volumineux : fichier conservé.');
    let data: unknown;
    try { data = JSON.parse(readFileSync(this.file, 'utf8')); } catch { throw new Error('Brouillon local illisible : fichier conservé, restauration manuelle requise.'); }
    if (!data || typeof data !== 'object') throw new Error('Brouillon local invalide : fichier conservé.');
    const stored = data as { schemaVersion?: unknown; project?: M0Project; receipts?: unknown };
    if (stored.schemaVersion !== 1 || !stored.project || stored.project.projectId !== 'project-m0' || !Number.isSafeInteger(stored.project.draftVersion) || stored.project.draftVersion < 0 || !Array.isArray(stored.receipts) || stored.receipts.length > 1000) throw new Error('Brouillon local invalide : fichier conservé.');
    try { validateSnapshot(stored.project.snapshot); } catch { throw new Error('Brouillon local invalide : fichier conservé.'); }
    if (!snapshotSchema(stored.project.snapshot) || stored.project.contentHash !== sha256(stored.project.snapshot)) throw new Error('Empreinte du brouillon local invalide : fichier conservé.');
    const receipts = new Map<string, { requestHash: string; result: M0CommandResult }>();
    for (const entry of stored.receipts) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || receipts.has(entry[0]) || !entry[1] || typeof entry[1] !== 'object') throw new Error('Reçus locaux invalides : fichier conservé.');
      const { requestHash, result } = entry[1];
      if (typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash) || !result || result.projectId !== stored.project.projectId || !Number.isSafeInteger(result.draftVersion) || result.draftVersion > stored.project.draftVersion || result.contentHash !== sha256(result.snapshot) || !snapshotSchema(result.snapshot) || typeof result.receiptId !== 'string') throw new Error('Reçu local invalide : fichier conservé.');
      receipts.set(entry[0], { requestHash, result });
    }
    this.project = structuredClone(stored.project);
    this.receipts = receipts;
  }

  override read(projectId: string): M0Project { this.load(); return super.read(projectId); }

  override commit(command: unknown): M0CommandResult {
    let lockFd: number;
    try { lockFd = openSync(this.lock, 'wx', 0o600); }
    catch { throw new Error('Stockage Manifest occupé ou verrouillé : réessayer après vérification.'); }
    this.ownsLock = true;
    let tmp: string | undefined;
    let markerCreated = false;
    let published = false;
    try {
      this.load();
      // Avoid virtual read reloading the state during the parent transaction.
      const result = super.commit(command);
      const content = JSON.stringify({ schemaVersion: 1, project: this.project, receipts: [...this.receipts] });
      if (Buffer.byteLength(content, 'utf8') > LocalProjectStore.maxBytes) throw new M0Error('RATE_LIMITED', 'Stockage local plein : aucune modification enregistrée.');
      // The durable marker precedes the first data write. If interrupted before
      // rename, fail closed on restart rather than fabricate an empty project.
      if (!existsSync(this.initialized)) {
        const marker = openSync(this.initialized, 'wx', 0o600);
        markerCreated = true;
        try { writeFileSync(marker, 'manifest-local-store-v1\n'); fsyncSync(marker); } finally { closeSync(marker); }
      }
      tmp = join(dirname(this.file), `project-m0-${randomUUID()}.tmp`);
      const fd = openSync(tmp, 'wx', 0o600);
      try { writeFileSync(fd, content, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
      this.renameFile(tmp, this.file); published = true; tmp = undefined; this.observedFile = true;
      return result;
    } finally {
      if (tmp && existsSync(tmp)) unlinkSync(tmp);
      // On an observed first-write failure, remove only our own marker while
      // still holding the lock. A process crash keeps it and fails closed.
      if (markerCreated && !published && !existsSync(this.file) && existsSync(this.initialized)) unlinkSync(this.initialized);
      closeSync(lockFd); unlinkSync(this.lock); this.ownsLock = false;
    }
  }
}

export function publicError(error: unknown) {
  const known = error instanceof M0Error;
  return {
    code: known ? error.code : 'INTERNAL_ERROR',
    message: known ? error.message : 'Le prototype a rencontré une erreur interne.',
    requestId: `request-${randomUUID()}`,
    retryable: false,
  };
}
