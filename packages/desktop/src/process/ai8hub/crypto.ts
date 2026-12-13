/**
 * 多端协作（S6）—— 凭证相关的 Node 侧小工具。
 *
 * 单独放一个文件，是因为上面几层（`common/ai8hub/*`）刻意不依赖 Node，
 * 而这里必须用 `node:crypto`。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 凭证哈希。
 *
 * 用 sha256 而不是 bcrypt/scrypt：这里的凭证是**本机生成的高熵随机串**（32 字节），
 * 不是人选的密码，不存在字典攻击面。用慢哈希只会让每次重连多花几百毫秒。
 * 将来如果开放「用户自设 token」，这里必须换成 scrypt。
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 32 字节随机凭证，hex 编码。 */
export function createToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * 恒定时间比较。
 *
 * 配对码、token 的比对都走这里。普通 `===` 会在第一个不同字节处返回，
 * 理论上能被计时出前缀。局域网场景风险低，但这种一行就能避免的洞不该留。
 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 从凭证明文里取一段用于界面显示的指纹，方便用户确认「是这台机器」。 */
export function tokenFingerprint(token: string): string {
  return hashToken(token).slice(0, 8);
}
