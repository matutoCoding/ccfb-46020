// 确定性随机数 (mulberry32), 保证测试云可复现
export class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  /** [0,1) 均匀 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** [min,max) 均匀 */
  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }
  /** 标准正态 (Box-Muller) */
  gauss(sigma = 1): number {
    const u = Math.max(this.next(), 1e-12);
    const v = this.next();
    return sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  /** 从数组中等概率取一个 */
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)];
  }
}

/** 全局默认种子, 生成的 80 树样地每次一致 (真值可复现) */
export const DEFAULT_SEED = 20261203;
