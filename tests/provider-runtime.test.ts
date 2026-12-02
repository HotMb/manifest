import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { heroProject } from './fixtures/m0-project.ts';
import { MemoryProjectStore } from '../services/api/src/domain.ts';
import { ProviderRuntimeConfigError, createSuggestionRuntime } from '../services/api/src/provider-runtime.ts';
import { createDesignerMcpServer } from '../services/api/src/mcp.ts';
import type { ProviderFetchResponse } from '@design-workbench/m0-contract';
import type { ChatGPTAuthManager } from '../services/api/src/chatgpt-auth/manager.ts';

const ok = (payload: unknown): ProviderFetchResponse => ({ ok: true, status: 200, json: async () => payload });

test('aucune configuration ne crée pas de job IA ou d’outil fournisseur', () => {
  assert.equal(createSuggestionRuntime(new MemoryProjectStore(heroProject()), {}), undefined);
});

test('la configuration incomplète est refusée au démarrage', () => {
  const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), { MANIFEST_PROVIDER: 'openai' });
  assert.equal(runtime?.getProviderRegistry().providers.find((p) => p.id === 'custom')?.status, 'error');
});

test('une configuration API incomplète n’est pas masquée par le gestionnaire OAuth', () => {
  const auth = {
    getStatus: () => ({ status: 'disconnected', usageMode: 'none' }),
  } as unknown as ChatGPTAuthManager;
  const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), { MANIFEST_PROVIDER: 'openai', MANIFEST_API_KEY: 'secret-test' }, undefined, auth);
  assert.equal(runtime?.getProviderRegistry().providers.find((p) => p.id === 'custom')?.errorCode, 'MISSING_CREDENTIAL');
  assert.doesNotMatch(JSON.stringify(runtime?.getProviderRegistry()), /secret-test/);
});

test('OpenAI utilise son endpoint officiel quand aucune base API n’est fournie', async () => {
  let seenUrl = '';
  const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), {
    MANIFEST_PROVIDER: 'openai', MANIFEST_MODEL: 'test-model', MANIFEST_API_KEY: 'temporary-test-key',
  }, async (url) => {
    seenUrl = url;
    return ok({ choices: [{ message: { content: '{"operations":[{"op":"update_props","pageId":"page-home","blockId":"block-hero","props":{"animation":"none"}}]}' } }] });
  });
  assert.ok(runtime);
  const job = runtime.start('project-m0', {
    idempotencyKey: 'official-openai-base', expectedDraftVersion: 0, editorSessionId: 'session-1', intentEpoch: 1,
    intent: 'Sans animation', provider: 'openai', model: 'test-model', mode: 'direct', selectedPageId: 'page-home', selectedBlockId: null,
  });
  assert.equal((await runtime.waitForCompletion(job.jobId)).state, 'succeeded');
  assert.equal(seenUrl, 'https://api.openai.com/v1/chat/completions');
});

test('une base API reste obligatoire pour les fournisseurs compatibles non OpenAI', () => {
  const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), {
    MANIFEST_PROVIDER: 'deepseek', MANIFEST_MODEL: 'test-model', MANIFEST_API_KEY: 'temporary-test-key',
  });
  assert.equal(runtime?.getProviderRegistry().providers.find((p) => p.id === 'custom')?.status, 'error');
});

test('une adresse API invalide ne bloque pas le démarrage, avec ou sans OAuth', () => {
  const auth = { getStatus: () => ({ status: 'disconnected', usageMode: 'none' }) } as unknown as ChatGPTAuthManager;
  for (const url of ['pas une URL', 'http://example.com/v1', 'https://user:secret@example.com']) {
    for (const manager of [undefined, auth]) {
      const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), { MANIFEST_PROVIDER: 'openai', MANIFEST_MODEL: 'test-model', MANIFEST_API_KEY: 'test-key', MANIFEST_API_BASE_URL: url }, undefined, manager);
      assert.equal(runtime?.getProviderRegistry().providers.find((provider) => provider.id === 'custom')?.status, 'error');
      assert.doesNotMatch(JSON.stringify(runtime?.getProviderRegistry()), /test-key|user:secret/);
    }
  }
});

test('la configuration hôte injecte la clé seulement dans l’adaptateur', async () => {
  let authorization = '';
  const projectStore = new MemoryProjectStore(heroProject());
  const runtime = createSuggestionRuntime(projectStore, {
    MANIFEST_PROVIDER: 'openai', MANIFEST_MODEL: 'test-model', MANIFEST_API_BASE_URL: 'https://api.example.test/v1', MANIFEST_API_KEY: 'temporary-test-key',
  }, async (_url, init) => {
    authorization = init.headers.authorization ?? '';
    return ok({ choices: [{ message: { content: '{"operations":[{"op":"update_props","pageId":"page-home","blockId":"block-hero","props":{"animation":"none"}}]}' } }] });
  });
  assert.ok(runtime);
  const job = runtime.start('project-m0', {
    idempotencyKey: 'runtime-job', expectedDraftVersion: 0, editorSessionId: 'session-1', intentEpoch: 1,
    intent: 'Sans animation', provider: 'openai', model: 'test-model', mode: 'direct', selectedPageId: 'page-home', selectedBlockId: null,
  });
  const done = await runtime.waitForCompletion(job.jobId);
  assert.equal(done.state, 'succeeded');
  assert.equal(authorization, 'Bearer temporary-test-key');
  assert.equal(JSON.stringify(done).includes('temporary-test-key'), false);
  assert.equal(JSON.stringify(runtime.getUpdates(job.jobId)).includes('temporary-test-key'), false);
  assert.equal(JSON.stringify(runtime.readProposal(done.proposalIds[0]!)).includes('temporary-test-key'), false);
  assert.equal(projectStore.read('project-m0').draftVersion, 0);
});

test('l’API OpenAI reste un choix distinct et explicite quand OAuth ChatGPT est présent', async () => {
  const auth = {
    getStatus: () => ({ status: 'disconnected', usageMode: 'none' }),
    getStatusAndRefresh: async () => ({ status: 'disconnected', usageMode: 'none' }),
    hasSavedRegistration: () => true,
    getVisibleModels: async () => [],
    getAccessToken: async () => { throw Object.assign(new Error('not authorized'), { code: 'authorization_expired' }); },
  } as unknown as ChatGPTAuthManager;
  const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), {
    MANIFEST_PROVIDER: 'openai', MANIFEST_MODEL: 'api-model', MANIFEST_API_BASE_URL: 'https://api.example.test/v1', MANIFEST_API_KEY: 'separate-billing-test-key',
  }, async () => ok({ choices: [] }), auth);
  assert.ok(runtime);
  await runtime.refreshProviderRegistry();
  const registry = runtime.getProviderRegistry();
  const chatgpt = registry.providers.find((provider) => provider.id === 'openai')!;
  const apiAlternative = registry.providers.find((provider) => provider.label.startsWith('OpenAI API'))!;
  assert.equal(chatgpt.protocol, 'openai-responses');
  assert.equal(chatgpt.status, 'disconnected');
  assert.equal(chatgpt.models.length, 0);
  assert.equal(apiAlternative.id, 'custom');
  assert.equal(apiAlternative.status, 'configured');
  assert.equal(apiAlternative.models[0]?.providerId, 'custom');
  assert.equal(JSON.stringify(registry).includes('separate-billing-test-key'), false);
});

test('un modèle ChatGPT et l’API facturée distinctement peuvent coexister sans sélection ni bascule côté runtime', async () => {
  const auth = {
    getStatus: () => ({ status: 'connected', usageMode: 'chatgpt-plan' }),
    getStatusAndRefresh: async () => ({ status: 'connected', usageMode: 'chatgpt-plan' }),
    hasSavedRegistration: () => true,
    getVisibleModels: async () => [{ id: 'chatgpt-plan-model', label: 'Modèle ChatGPT' }],
    getAccessToken: async () => 'delegated-plan-test-token',
  } as unknown as ChatGPTAuthManager;
  let apiAuthorization = '';
  const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), {
    MANIFEST_PROVIDER: 'openai', MANIFEST_MODEL: 'api-model', MANIFEST_API_BASE_URL: 'https://api.example.test/v1', MANIFEST_API_KEY: 'explicit-api-test-key',
  }, async (_url, init) => {
    apiAuthorization = init.headers.authorization ?? '';
    return ok({ choices: [{ message: { content: '{"operations":[{"op":"update_props","pageId":"page-home","blockId":"block-hero","props":{"animation":"none"}}],"rationale":"Aucune modification."}' } }] });
  }, auth);
  assert.ok(runtime);
  await runtime.refreshProviderRegistry();
  const registry = runtime.getProviderRegistry();
  assert.deepEqual(registry.providers.find((provider) => provider.id === 'openai')?.models.map((model) => model.id), ['chatgpt-plan-model']);
  assert.deepEqual(registry.providers.find((provider) => provider.id === 'custom')?.models.map((model) => model.id), ['api-model']);
  const job = runtime.start('project-m0', {
    idempotencyKey: 'explicit-api-choice', expectedDraftVersion: 0, editorSessionId: 'session-1', intentEpoch: 1,
    intent: 'Aucune modification', provider: 'custom', model: 'api-model', mode: 'direct', selectedPageId: 'page-home', selectedBlockId: null,
  });
  const done = await runtime.waitForCompletion(job.jobId);
  assert.equal(done.state, 'succeeded');
  assert.equal(apiAuthorization, 'Bearer explicit-api-test-key');
});

test('le runtime n’accepte que les fournisseurs au protocole compatible actuel', () => {
  const config = { MANIFEST_PROVIDER: 'anthropic', MANIFEST_MODEL: 'model', MANIFEST_API_BASE_URL: 'https://api.example.test', MANIFEST_API_KEY: 'dummy' };
  const runtime = createSuggestionRuntime(new MemoryProjectStore(heroProject()), config);
  assert.equal(runtime?.getProviderRegistry().providers.find((p) => p.id === 'custom')?.status, 'error');
});

test('aucune métadonnée MCP ne révèle la clé pendant le cycle suggestion', async (t) => {
  const apiKey = 'mcp-only-test-secret';
  const store = new MemoryProjectStore(heroProject());
  const runtime = createSuggestionRuntime(store, {
    MANIFEST_PROVIDER: 'openai', MANIFEST_MODEL: 'test-model', MANIFEST_API_BASE_URL: 'https://api.example.test/v1', MANIFEST_API_KEY: apiKey,
  }, async () => ok({ choices: [{ message: { content: '{"operations":[{"op":"update_props","pageId":"page-home","blockId":"block-hero","props":{"animation":"none"}}]}' } }] }));
  assert.ok(runtime);
  const server = createDesignerMcpServer({ store, suggestionJobs: runtime });
  const client = new Client({ name: 'secret-metadata-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport); await client.connect(clientTransport);
  const started = await client.callTool({ name: 'start_suggestion', arguments: {
    projectId: 'project-m0', idempotencyKey: 'secret-check', expectedDraftVersion: 0, editorSessionId: 'session-1', intentEpoch: 1,
    intent: 'Sans animation', provider: 'openai', model: 'test-model', mode: 'direct', selectedPageId: 'page-home', selectedBlockId: null,
  } });
  assert.equal(JSON.stringify(started._meta).includes(apiKey), false);
  const jobId = (started.structuredContent as { jobId: string }).jobId;
  const completed = await runtime.waitForCompletion(jobId);
  const updates = await client.callTool({ name: 'get_job_updates', arguments: { jobId, afterSeq: 0, limit: 100 } });
  const proposal = await client.callTool({ name: 'read_proposal', arguments: { proposalId: completed.proposalIds[0] } });
  assert.equal(JSON.stringify(updates._meta).includes(apiKey), false);
  assert.equal(JSON.stringify(proposal._meta).includes(apiKey), false);
});
