import { Item, Warehouse } from './models';
import { logger } from './logger';
import { metrics } from './metrics';

// Tracks stock levels across warehouses.
export class InventoryService {
  private readonly stock = new Map<string, number>();
  private readonly warehouses: Warehouse[] = [];

  constructor(private readonly max: number) {}

  addWarehouse(w: Warehouse): void {
    this.warehouses.push(w);
    logger.info(`Added warehouse ${w.name}`);
  }

  receive(item: Item, qty: number): void {
    if (qty <= 0) {
      throw new RangeError('Quantity too low');
    }
    const current = this.stock.get(item.sku) ?? 0;
    const next = Math.min(current + qty, this.max);
    this.stock.set(item.sku, next);
    metrics.increment('inventory.received', qty);
  }

  ship(item: Item, qty: number): boolean {
    const current = this.stock.get(item.sku) ?? 0;
    if (current < qty) {
      return false;
    }
    this.stock.set(item.sku, current - qty);
    return true;
  }

  countAll(): number {
    let total = 0;
    for (const q of this.stock.values()) total += q;
    return total;
  }
}
