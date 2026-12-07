// 极简 JSON 快照台账（本地交接服务单进程使用；原子替换写入）。
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class JsonStore {
  constructor(file) {
    this.file = file;
  }

  load() {
    try {
      if (!existsSync(this.file)) return null;
      return JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (err) {
      // 台账损坏不阻断启动：备份后以空台账启动。
      try {
        renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
      } catch { /* ignore */ }
      return null;
    }
  }

  save(data) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, this.file);
  }
}
