/**
 * 按服务器隔离的「操作路径记忆」。
 *
 * 目的：用户在某台机器上摸索出一条路径（例如「查看理财通资产：搜索框→公众号→买理财→…」），
 * 下次在同一台机器上对话时，Agent 能直接复用，不必每次重新试探。
 *
 * 存储：~/.aicmd/ai-memory/<hash>.json（hash 来自服务器标识，避免路径穿越）。
 * 每条记忆：goal（要做的事）、steps（有序步骤）、hints（踩坑提示）、saveCount、useCount、时间戳。
 * 同一服务器下 goal 归一化后相同则视为同一条：再次保存会更新步骤并累加 saveCount；
 * useCount 仅在 Agent 实际照做该路径（markUsed）时累加，用于衡量可靠度。
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  MemoryExtractor, SceneAggregator, PersonaGenerator,
  MemoryRecallEngine, formatRecallForPrompt,
} from '@cicctencent/agent-core';
import type {
  LLMProvider, Message, MemoryEntry, MemoryLayer, MemoryServiceLike,
} from '@cicctencent/agent-core';
import { getDataDir, ensureDir } from '../utils/data-dir';

export interface WorkflowMemory {
  id: string;
  goal: string;
  steps: string[];
  hints?: string[];
  createdAt: number;
  updatedAt: number;
  /** 被保存/更新的次数（同 goal 再次 remember） */
  saveCount: number;
  /** Agent 实际按此路径执行的次数（markUsed） */
  useCount: number;
}

interface MemoryFile {
  version: 1;
  /** 服务器标识：connectionId 或 host，仅作展示，不参与文件名 */
  serverKey: string;
  label?: string;
  workflows: WorkflowMemory[];
  /** agent-core 抽取/聚合出的长期记忆条目（L1 原子事实 / L2 场景 / L3 画像） */
  entries?: MemoryEntry[];
  /** L2/L3 触发计数，按服务器独立保存，避免全局 checkpoint 把不同机器的记忆混在一起 */
  l2SeenL1?: number;
  l3SeenL2?: number;
}

const L2_THRESHOLD = 5;
const L3_THRESHOLD = 3;

/** 从 RDP 客户端信息推导稳定的服务器标识。connectionId 优先，其次 host+username。 */
export function serverKeyOf(info: { connectionId?: string; host?: string; username?: string; name?: string } | undefined): string {
  if (!info) return '';
  if (info.connectionId) return `conn:${info.connectionId}`;
  if (info.host) return `host:${info.host}${info.username ? `@${info.username}` : ''}`;
  if (info.name) return `name:${info.name}`;
  return '';
}

function normalizeGoal(goal: string): string {
  return goal.trim().toLowerCase().replace(/\s+/g, ' ');
}

function fileKey(serverKey: string): string {
  return crypto.createHash('sha256').update(serverKey).digest('hex').slice(0, 20);
}

/** 兼容字段缺失/类型错误的长期记忆条目 */
function normalizeEntry(e: any): MemoryEntry | null {
  if (!e || typeof e !== 'object' || typeof e.key !== 'string' || !e.key || typeof e.content !== 'string') return null;
  const layer: MemoryLayer = e.memoryLayer === 'L2' || e.memoryLayer === 'L3' ? e.memoryLayer : 'L1';
  return {
    id: typeof e.id === 'string' && e.id ? e.id : entryId(e.key),
    key: e.key,
    content: e.content,
    category: typeof e.category === 'string' ? e.category : 'custom',
    importance: Number.isFinite(e.importance) ? Math.min(5, Math.max(1, Math.floor(e.importance))) : 3,
    createdAt: typeof e.createdAt === 'string' ? e.createdAt : new Date().toISOString(),
    updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : new Date().toISOString(),
    memoryLayer: layer,
    ...(e.sourceSessionId ? { sourceSessionId: String(e.sourceSessionId) } : {}),
    ...(e.sourceTimestamp ? { sourceTimestamp: String(e.sourceTimestamp) } : {}),
    ...(e.sceneId ? { sceneId: String(e.sceneId) } : {}),
    ...(e.personaFacet ? { personaFacet: String(e.personaFacet) } : {}),
    ...(e.sourceLayer ? { sourceLayer: e.sourceLayer as MemoryLayer } : {}),
    ...(Array.isArray(e.sourceIds) ? { sourceIds: e.sourceIds.map(String) } : {}),
  };
}

function entryId(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** 兼容旧版文件（只有 useCount 没有 saveCount）与字段缺失/类型错误的数据 */
function normalizeMemory(w: any): WorkflowMemory {
  const n = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback);
  return {
    id: typeof w.id === 'string' && w.id ? w.id : crypto.randomBytes(6).toString('hex'),
    goal: w.goal,
    steps: w.steps.map((s: unknown) => String(s ?? '').trim()).filter(Boolean).slice(0, 40),
    hints: Array.isArray(w.hints) ? w.hints.map((h: unknown) => String(h ?? '').trim()).filter(Boolean).slice(0, 20) : undefined,
    createdAt: n(w.createdAt, Date.now()),
    updatedAt: n(w.updatedAt, Date.now()),
    // 旧版文件把保存次数记在 useCount 里，迁移时归入 saveCount，useCount 从 0 开始
    saveCount: n(w.saveCount, n(w.useCount, 1)),
    useCount: typeof w.saveCount === 'number' ? n(w.useCount, 0) : 0,
  };
}

export class AiMemoryService {
  private readonly dir = path.join(getDataDir(), 'ai-memory');
  private cache = new Map<string, MemoryFile>();

  constructor() {
    ensureDir(this.dir);
  }

  private filePath(serverKey: string): string {
    return path.join(this.dir, `${fileKey(serverKey)}.json`);
  }

  private load(serverKey: string): MemoryFile {
    const cached = this.cache.get(serverKey);
    if (cached) return cached;
    const file: MemoryFile = { version: 1, serverKey, workflows: [] };
    try {
      const p = this.filePath(serverKey);
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (parsed?.version === 1 && Array.isArray(parsed.workflows)) {
          file.label = parsed.label;
          file.workflows = parsed.workflows
            .filter((w: any) => w && typeof w.goal === 'string' && Array.isArray(w.steps))
            .map((w: any) => normalizeMemory(w));
          if (Array.isArray(parsed.entries)) {
            file.entries = parsed.entries.map(normalizeEntry).filter((e: MemoryEntry | null): e is MemoryEntry => !!e);
          }
          if (Number.isFinite(parsed.l2SeenL1)) file.l2SeenL1 = parsed.l2SeenL1;
          if (Number.isFinite(parsed.l3SeenL2)) file.l3SeenL2 = parsed.l3SeenL2;
        }
      }
    } catch { /* 损坏文件按空记忆处理，不阻断 Agent */ }
    this.cache.set(serverKey, file);
    return file;
  }

  private persist(serverKey: string, file: MemoryFile): void {
    try {
      ensureDir(this.dir);
      const p = this.filePath(serverKey);
      const tmp = `${p}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(file, null, 2), 'utf-8');
      fs.renameSync(tmp, p);
      this.cache.set(serverKey, file);
    } catch { /* 记忆写入失败不应影响主流程 */ }
  }

  /**
   * 记住一条操作路径。goal 相同（归一化后）则更新步骤并累加 saveCount。
   * @returns 新增/更新后的记忆，以及是新增还是更新
   */
  remember(
    serverKey: string,
    goal: string,
    steps: string[],
    hints?: string[],
    label?: string,
  ): { memory: WorkflowMemory; action: 'created' | 'updated' } {
    const key = serverKey.trim();
    if (!key) throw new Error('serverKey is required');
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw new Error('goal is required');
    const cleanSteps = steps.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 40);
    if (!cleanSteps.length) throw new Error('steps must contain at least one non-empty step');
    const cleanHints = Array.isArray(hints) && hints.length ? hints.map((h) => String(h || '').trim()).filter(Boolean).slice(0, 20) : undefined;

    const file = this.load(key);
    if (label) file.label = label;
    const norm = normalizeGoal(cleanGoal);
    const existing = file.workflows.find((w) => normalizeGoal(w.goal) === norm);
    let action: 'created' | 'updated' = 'created';
    let memory: WorkflowMemory;
    if (existing) {
      action = 'updated';
      existing.steps = cleanSteps;
      if (cleanHints) existing.hints = cleanHints;
      existing.updatedAt = Date.now();
      existing.saveCount += 1;
      memory = existing;
    } else {
      memory = {
        id: crypto.randomBytes(6).toString('hex'),
        goal: cleanGoal,
        steps: cleanSteps,
        hints: cleanHints,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        saveCount: 1,
        useCount: 0,
      };
      file.workflows.push(memory);
      // 控制体积：最多 50 条，超出丢弃最旧且用得最少的
      if (file.workflows.length > 50) {
        file.workflows.sort((a, b) => (a.useCount - b.useCount) || (a.updatedAt - b.updatedAt));
        const evicted = file.workflows.slice(0, file.workflows.length - 50);
        file.workflows = file.workflows.slice(-50);
        for (const w of evicted) console.warn(`[AiMemory] workflow limit reached, evicted "${w.goal}" (${w.id})`);
      }
    }
    this.persist(key, file);
    return { memory, action };
  }

  list(serverKey: string): WorkflowMemory[] {
    const key = serverKey.trim();
    if (!key) return [];
    // 按最近使用排序，最常用的排前面
    return [...this.load(key).workflows].sort((a, b) => (b.useCount - a.useCount) || (b.updatedAt - a.updatedAt));
  }

  /** Agent 实际照做某条路径后调用：累加 useCount。按 id 或 goal 查找，找不到返回 null。 */
  markUsed(serverKey: string, goalOrId: string): WorkflowMemory | null {
    const key = serverKey.trim();
    if (!key) return null;
    const file = this.load(key);
    const needle = normalizeGoal(goalOrId || '');
    const w = file.workflows.find((x) => x.id === goalOrId || (needle && normalizeGoal(x.goal) === needle));
    if (!w) return null;
    w.useCount += 1;
    w.updatedAt = Date.now();
    this.persist(key, file);
    return w;
  }

  forget(serverKey: string, goalOrId: string): boolean {
    const key = serverKey.trim();
    if (!key) return false;
    const file = this.load(key);
    const needle = normalizeGoal(goalOrId);
    const idx = file.workflows.findIndex((w) => w.id === goalOrId || normalizeGoal(w.goal) === needle);
    if (idx < 0) return false;
    file.workflows.splice(idx, 1);
    this.persist(key, file);
    return true;
  }

  // ===== agent-core 长期记忆：按服务器隔离的 L1/L2/L3 条目 =====

  getKeys(serverKey: string): string[] {
    const key = serverKey.trim();
    if (!key) return [];
    return (this.load(key).entries || []).map((e) => e.key);
  }

  getAllEntries(serverKey: string, layer?: MemoryLayer): MemoryEntry[] {
    const key = serverKey.trim();
    if (!key) return [];
    const entries = this.load(key).entries || [];
    return entries
      .filter((e) => !layer || e.memoryLayer === layer)
      .map((e) => ({ ...e }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** agent-core MemoryServiceLike 适配：所有读写都绑定到指定服务器的记忆文件 */
  memoryService(serverKey: string): MemoryServiceLike {
    const key = serverKey.trim();
    return {
      getKeys: () => this.getKeys(key),
      getAllEntries: (layer?: MemoryLayer) => this.getAllEntries(key, layer),
      save: (
        entryKey: string, content: string, category: string, importance: number,
        extras?: Partial<Pick<MemoryEntry, 'memoryLayer' | 'sourceSessionId' | 'sourceTimestamp' | 'sceneId' | 'sourceLayer' | 'sourceIds'>>,
      ) => this.saveEntry(key, entryKey, content, category, importance, extras),
    };
  }

  /** 与 agent-core 一致的 upsert 语义：同 key 覆盖内容、保留创建时间 */
  saveEntry(
    serverKey: string,
    key: string,
    content: string,
    category: string,
    importance: number,
    extras?: Partial<Pick<MemoryEntry, 'memoryLayer' | 'sourceSessionId' | 'sourceTimestamp' | 'sceneId' | 'sourceLayer' | 'sourceIds'>>,
  ): MemoryEntry {
    const server = serverKey.trim();
    if (!server) throw new Error('serverKey is required');
    const cleanKey = String(key || '').trim();
    if (!cleanKey) throw new Error('memory key is required');
    const file = this.load(server);
    if (!file.entries) file.entries = [];
    const now = new Date().toISOString();
    const existing = file.entries.find((e) => e.key === cleanKey);
    if (existing) {
      existing.content = String(content ?? '');
      existing.category = String(category || 'custom');
      existing.importance = Number.isFinite(importance) ? Math.min(5, Math.max(1, Math.floor(importance))) : 3;
      Object.assign(existing, extras || {});
      existing.updatedAt = now;
      this.persist(server, file);
      return { ...existing };
    }
    const entry: MemoryEntry = {
      id: entryId(cleanKey),
      key: cleanKey,
      content: String(content ?? ''),
      category: String(category || 'custom'),
      importance: Number.isFinite(importance) ? Math.min(5, Math.max(1, Math.floor(importance))) : 3,
      createdAt: now,
      updatedAt: now,
      memoryLayer: 'L1',
      ...(extras || {}),
    };
    file.entries.push(entry);
    this.persist(server, file);
    return { ...entry };
  }

  deleteEntry(serverKey: string, id: string): boolean {
    const key = serverKey.trim();
    if (!key) return false;
    const file = this.load(key);
    const idx = (file.entries || []).findIndex((e) => e.id === id || e.key === id);
    if (idx < 0) return false;
    file.entries!.splice(idx, 1);
    this.persist(key, file);
    return true;
  }

  /** 面板用的完整记忆列表（操作路径 + 长期记忆） */
  listMemories(serverKey: string): { label?: string; workflows: WorkflowMemory[]; entries: MemoryEntry[] } {
    const key = serverKey.trim();
    if (!key) return { workflows: [], entries: [] };
    const file = this.load(key);
    return {
      label: file.label,
      workflows: this.list(key),
      entries: this.getAllEntries(key),
    };
  }

  /** 删除一条记忆：kind=workflow 按 id/goal，kind=entry 按 id/key */
  deleteMemory(serverKey: string, kind: 'workflow' | 'entry', id: string): boolean {
    return kind === 'workflow' ? this.forget(serverKey, id) : this.deleteEntry(serverKey, id);
  }

  /**
   * 复用 agent-core 的抽取器与聚合器，在本机记忆文件内做 L1→L2→L3 渐进提炼。
   * 不用 agent-core 的 MemoryPipeline，是因为它的 checkpoint 是全局单例；
   * 这里把触发计数放在按服务器隔离的文件里，避免 A 机器的对话触发 B 机器的聚合。
   */
  async extractAndConsolidate(serverKey: string, llmProvider: LLMProvider, messages: Message[]): Promise<{ l1: number; l2: boolean; l3: boolean }> {
    const key = serverKey.trim();
    if (!key) return { l1: 0, l2: false, l3: false };
    const result = { l1: 0, l2: false, l3: false };
    const file = this.load(key);
    const extractor = new MemoryExtractor({ llmProvider, maxFactsPerSession: 5 });
    const facts = await extractor.extract(messages, key, this.getKeys(key));
    for (const fact of facts) {
      this.saveEntry(key, fact.key, fact.content, fact.category, fact.importance, {
        memoryLayer: 'L1', sourceSessionId: fact.sourceSessionId,
        sourceTimestamp: new Date().toISOString(),
      });
    }
    result.l1 = facts.length;
    if (!facts.length) return result;

    const l1Entries = this.getAllEntries(key, 'L1');
    if (l1Entries.length - (file.l2SeenL1 || 0) >= L2_THRESHOLD) {
      try {
        const existingScenes = this.getAllEntries(key, 'L2').map((e) => ({
          sceneId: e.sceneId || e.key,
          title: e.key,
          description: e.content,
          atomIds: e.sourceIds || [],
        }));
        const aggregator = new SceneAggregator({ llmProvider });
        const scenes = await aggregator.aggregate(
          l1Entries.map((e) => ({ id: e.id, key: e.key, content: e.content, category: e.category })),
          existingScenes,
        );
        for (const scene of scenes) {
          this.saveEntry(key, scene.sceneId, `${scene.title}\n${scene.description}`, 'scene', 4, {
            memoryLayer: 'L2', sceneId: scene.sceneId, sourceLayer: 'L1', sourceIds: scene.atomIds,
          });
        }
        for (const scene of scenes) {
          for (const atomId of scene.atomIds) {
            const atom = l1Entries.find((e) => e.id === atomId);
            if (atom) {
              this.saveEntry(key, atom.key, atom.content, atom.category, atom.importance, {
                memoryLayer: 'L1', sceneId: scene.sceneId,
              });
            }
          }
        }
        file.l2SeenL1 = l1Entries.length;
        this.persist(key, file);
        result.l2 = true;
      } catch (err: any) {
        console.warn(`[AiMemory] L2 aggregation failed: ${err?.message || err}`);
      }
    }

    const l2Entries = this.getAllEntries(key, 'L2');
    if (l2Entries.length - (file.l3SeenL2 || 0) >= L3_THRESHOLD) {
      try {
        const generator = new PersonaGenerator({ llmProvider });
        const persona = await generator.generate(
          l2Entries.map((e) => ({
            sceneId: e.sceneId || e.key,
            title: e.key,
            description: e.content,
            atomIds: e.sourceIds || [],
          })),
          this.getAllEntries(key, 'L3')[0]?.content,
        );
        if (persona) {
          this.saveEntry(key, 'user_persona', persona, 'persona', 5, {
            memoryLayer: 'L3', sourceLayer: 'L2', sourceIds: l2Entries.map((e) => e.id),
          });
          file.l3SeenL2 = l2Entries.length;
          this.persist(key, file);
          result.l3 = true;
        }
      } catch (err: any) {
        console.warn(`[AiMemory] L3 persona generation failed: ${err?.message || err}`);
      }
    }
    return result;
  }

  /** 按当前用户输入做相关性召回，返回可直接注入 system prompt 的文本 */
  async buildRecallSection(serverKey: string, userText: string): Promise<string> {
    const entries = this.getAllEntries(serverKey);
    if (!entries.length || !userText?.trim()) return '';
    const engine = new MemoryRecallEngine();
    const result = await engine.recall(userText, entries, { maxResults: 5 });
    if (!result.entries.length) return '';
    // agent-core 的分数包含重要度/时效性基线，完全没命中关键词的记忆也会过阈值；
    // 这里只保留真正命中的条目，避免把无关记忆塞进提示词。
    const terms: string[] = (engine as any).extractTerms(userText) || [];
    const relevant = result.entries.filter((e) => {
      const text = `${e.key} ${e.content} ${e.category}`.toLowerCase();
      return terms.some((term) => text.includes(term.toLowerCase()));
    });
    if (!relevant.length) return '';
    return formatRecallForPrompt({ ...result, entries: relevant });
  }

  /** 生成注入 system prompt 的文本；没有记忆时返回空字符串。 */
  buildPromptSection(serverKey: string): string {
    const workflows = this.list(serverKey);
    if (!workflows.length) return '';
    const file = this.load(serverKey);
    const lines = [
      '[Remembered workflows on this machine]',
      'These are paths the user has used before on THIS machine. If the request matches one, follow the remembered steps directly instead of exploring from scratch. Adapt steps if the screen differs; correct and save a better path if one becomes outdated. ' +
      'After you finish a task by following one of these paths, call mark_workflow_used with its goal so reliability can be tracked.',
    ];
    if (file.label) lines.push(`Machine: ${file.label}`);
    workflows.slice(0, 20).forEach((w, i) => {
      lines.push(`${i + 1}. Goal: ${w.goal}`);
      w.steps.forEach((s, j) => lines.push(`   ${j + 1}) ${s}`));
      if (w.hints?.length) lines.push(`   Hints: ${w.hints.join('; ')}`);
      lines.push(`   (followed ${w.useCount} time${w.useCount === 1 ? '' : 's'}, saved ${w.saveCount} time${w.saveCount === 1 ? '' : 's'})`);
    });
    return lines.join('\n');
  }

  /** 清空缓存（主要用于测试） */
  clearCache(): void {
    this.cache.clear();
  }
}
