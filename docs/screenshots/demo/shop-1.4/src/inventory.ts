import { Item, Warehouse } from './models';
import { logger } from './logger';

// Tracks stock levels across warehouses.
export class InventoryService {
  private readonly stock = new Map<string, number>();
  private readonly warehouses: Warehouse[] = [];

  constructor(private readonly max: number) {}

  addWarehouse(w: Warehouse): void {
    this.warehouses.push(w);
    logger.info('Added warehouse ' + w.name);
  }

  receive(item: Item, qty: number): void {
    if (qty <= 0) {
      throw new Error('Quantity too low');
    }
    const current = this.stock.get(item.sku) ?? 0;
    this.stock.set(item.sku, current + qty);
  }

  ship(item: Item, qty: number): boolean {
    const current = this.stock.get(item.sku) ?? 0;
    if (current < qty) {
      return false;
    }
    this.stock.set(item.sku, current - qty);
    return true;
  }

  // Deprecated: use countAll() instead.
  legacyCount(): number {
    let total = 0;
    for (const q of this.stock.values()) total += q;
    return total;
  }
}
