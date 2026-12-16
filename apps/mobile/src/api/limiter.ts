export type Limiter = {
  acquire(first?: boolean): Promise<() => void>;
  refuse(error: Error): void;
};

type Waiter = { first: boolean; admit(): void; refuse(error: Error): void };

export function createLimiter(limit: number): Limiter {
  let active = 0;
  const waiting: Waiter[] = [];
  const slot = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiting.shift();
      if (next) next.admit();
      else active--;
    };
  };
  return {
    acquire(first = false) {
      if (active < limit) {
        active++;
        return Promise.resolve(slot());
      }
      return new Promise((resolve, reject) => {
        const waiter: Waiter = { first, admit: () => resolve(slot()), refuse: reject };
        const behind = first ? waiting.findIndex((item) => !item.first) : -1;
        if (behind === -1) waiting.push(waiter);
        else waiting.splice(behind, 0, waiter);
      });
    },
    refuse(error) {
      for (const waiter of waiting.splice(0)) waiter.refuse(error);
    },
  };
}
