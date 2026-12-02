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
}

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
