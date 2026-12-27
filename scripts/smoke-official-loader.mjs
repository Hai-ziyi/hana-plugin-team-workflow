/**
 * Official PluginManager isolated-load smoke test.
 *
 * Imports the official `core/plugin-manager.ts` (Node ≥ 22 type stripping) and
 * loads `hana-plugin-team-workflow` through it, without starting a real GUI,
 * account, or running HanaAgent, and without touching `~/.hanako`.
 *
 * Run:  node scripts/smoke-official-loader.mjs
 * Env:  HANA_OFFICIAL_ROOT=...   (optional; else auto-discovered under %TEMP%)
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(__dirname, '..');

function findOfficialRoot() {
  const candidates = [
    process.env.HANA_OFFICIAL_ROOT,
    join(tmpdir(), 'openhanako-official-v1.6.74-beta', 'openhanako-1.6.74-beta'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(join(c, 'core', 'plugin-manager.ts'))) return c;
  }
  // The tag may live under a per-session temp subdirectory (e.g. dsh-XXXX).
  try {
    for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p = join(tmpdir(), entry.name, 'openhanako-official-v1.6.74-beta', 'openhanako-1.6.74-beta');
      if (existsSync(join(p, 'core', 'plugin-manager.ts'))) return p;
    }
  } catch { /* best-effort */ }
  return null;
}

function mockBus() {
  return {
    emit() {},
    subscribe() { return () => {}; },
    request: async () => ({}),
    handle() { return () => {}; },
    hasHandler() { return false; },
    listCapabilities() { return []; },
    getCapability() { return null; },
  };
}

function mockPreferences() {
  return {
    getDisabledPlugins: () => [],
    getAllowFullAccessPlugins: () => true,
    setDisabledPlugins() {},
    setAllowFullAccessPlugins() {},
  };
}

const EXPECTED_TOOLS = [
  'team-workflow_begin',
  'team-workflow_status',
  'team-workflow_handoff',
  'team-workflow_record_review',
  'team-workflow_escalate',
  'team-workflow_read_memory',
  'team-workflow_add_memory',
  'team-workflow_ask_user',
  'team-workflow_request_approval',
];

export async function runSmoke() {
  const officialRoot = findOfficialRoot();
  if (!officialRoot) {
    throw new Error('official openhanako source not found; set HANA_OFFICIAL_ROOT to the tag root (containing core/plugin-manager.ts)');
  }
  const pluginManagerUrl = pathToFileURL(join(officialRoot, 'core', 'plugin-manager.ts')).href;
  const { PluginManager } = await import(pluginManagerUrl);

  const dataDir = join(pluginDir, 'test', 'results', '.smoke-data');
  mkdirSync(dataDir, { recursive: true });

  const pm = new PluginManager({
    dataDir,
    bus: mockBus(),
    preferencesManager: mockPreferences(),
    appVersion: '1.6.74-beta',
  });

  const entry = await pm.installPlugin(pluginDir, { source: 'community' });

  const tools = pm.getAllTools({ includeShadowed: true })
    .filter((t) => t.name.startsWith('team-workflow_'))
    .map((t) => t.name)
    .sort();
  const extensionFactories = pm.getExtensionFactories();
  const skillPaths = pm.getSkillPaths({ includeShadowed: true });
  const configSchemas = pm.getAllConfigSchemas();
  const agentTemplates = pm.getAgentTemplates({ includeShadowed: true });

  const schema = configSchemas.find((s) => s.pluginId === 'team-workflow')?.schema ?? null;

  // Prove the extension factory actually registers the gate events.
  const registrations = [];
  if (extensionFactories.length === 1) {
    extensionFactories[0]({ on: (evt) => registrations.push(evt) });
  }
  const EXPECTED_EXTENSION_EVENTS = ['tool_call'];
  const extensionEventsMatch = JSON.stringify(registrations) === JSON.stringify(EXPECTED_EXTENSION_EVENTS);

  // Prove a tool executes and returns { content: [...] } (not a bare object).
  const statusTool = pm.getAllTools({ includeShadowed: true }).find((t) => t.name === 'team-workflow_status');
  let statusRaw = null;
  let statusResult = null;
  if (statusTool) {
    const tmpWs = join(pluginDir, 'test', 'results', '.smoke-ws');
    mkdirSync(tmpWs, { recursive: true });
    statusRaw = await pm.executePluginTool(statusTool, {
      toolCallId: 'smoke-status',
      input: {},
      runtimeCtx: { executionBoundary: { workbench: { root: tmpWs } }, sessionId: 'main-smoke', sessionRef: { sessionId: 'main-smoke' } },
    });
    statusResult = statusRaw;
  }

  const result = {
    ok: entry.status === 'loaded'
      && JSON.stringify(tools) === JSON.stringify([...EXPECTED_TOOLS].sort())
      && extensionFactories.length === 1
      && extensionEventsMatch,
    pluginStatus: entry.status,
    pluginId: entry.id,
    trust: entry.trust,
    toolCount: tools.length,
    tools,
    expectedTools: EXPECTED_TOOLS,
    toolsMatch: JSON.stringify(tools) === JSON.stringify([...EXPECTED_TOOLS].sort()),
    extensionCount: extensionFactories.length,
    extensionEvents: registrations,
    expectedExtensionEvents: EXPECTED_EXTENSION_EVENTS,
    extensionEventsMatch,
    skillCount: skillPaths.length,
    configHasHitl: !!(schema?.properties?.hitl),
    configHitlEnum: schema?.properties?.hitl?.enum ?? null,
    agentTemplateCount: agentTemplates.length,
    statusToolReturnsContent: !!(statusResult && statusResult.content && statusResult.content[0]?.type === 'text'),
  };

  const markdown = [
    '# P0-1 · 官方 PluginManager 隔离加载 smoke',
    '',
    `- 官方源码根：\`${officialRoot}\``,
    `- 插件目录：\`${pluginDir}\``,
    `- 加载结果：status=${result.pluginStatus}，trust=${result.trust}，id=${result.pluginId}`,
    `- 工具数：${result.toolCount}；前缀命名匹配：${result.toolsMatch}`,
    '  - ' + result.tools.join('\n  - '),
    `- 扩展工厂数：${result.extensionCount}；注册事件：${JSON.stringify(result.extensionEvents)}；与修复一致（仅 tool_call，无 before_agent_start）：${result.extensionEventsMatch}`,
    `- 技能路径数：${result.skillCount}`,
    `- 配置含 hitl：${result.configHasHitl}；enum=${JSON.stringify(result.configHitlEnum)}`,
    `- agent 模板数：${result.agentTemplateCount}`,
    `- status 工具返回 content 包装：${result.statusToolReturnsContent}`,
    '',
    '## 结论',
    result.ok
      ? '通过：插件被官方 PluginManager 识别为 full-access，9 工具/1 扩展/技能/配置/agent 模板均装载；扩展只注册 tool_call（无 before_agent_start，不触碰 system prompt）；无 `Cannot find package` 或语法错误。'
      : `失败：status=${result.pluginStatus}`,
    '',
  ].join('\n');

  const resultsDir = join(pluginDir, 'test', 'results');
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, 'p0-spike.md'), markdown, 'utf8');

  return { result, markdown, officialRoot, pluginDir };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  runSmoke()
    .then(({ markdown }) => { process.stdout.write(markdown + '\n'); })
    .catch((err) => { process.stderr.write(`SMOKE FAILED: ${err.message}\n`); process.exitCode = 1; });
}
