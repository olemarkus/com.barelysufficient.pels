import type { InverterClaim, InverterWattClaim, InverterZeroExportClaim } from '../ports/inverterControl';
import type { InverterClaimStore } from './inverterClaimStore';

/** The held inverters as both lanes read them: the durable records plus which of them this process restored. */
export class InverterClaims {
  private loaded = false;
  private readonly claims = new Map<string, InverterClaim>();
  private readonly recovering = new Set<string>();
  private blocked: ReadonlySet<string> = new Set();

  constructor(private readonly store: InverterClaimStore) {}

  private read(): boolean {
    const read = this.store.readAll();
    if (read === null) return false;
    for (const [id, claim] of read.records) {
      if (this.claims.has(id)) continue;
      this.claims.set(id, claim);
      this.recovering.add(id);
    }
    this.blocked = read.blocked;
    this.loaded = true;
    return true;
  }

  ready(deviceId: string): boolean {
    if ((!this.loaded || this.blocked.has(deviceId)) && !this.read()) return false;
    return !this.blocked.has(deviceId);
  }

  allReady(): boolean { return this.loaded && this.blocked.size === 0; }

  heldDeviceIds(): readonly string[] {
    if (!this.allReady()) this.read();
    return [...this.claims.keys()];
  }

  has(deviceId: string): boolean { return this.claims.has(deviceId); }
  get(deviceId: string): InverterClaim | undefined { return this.claims.get(deviceId); }
  isRecovering(deviceId: string): boolean { return this.recovering.has(deviceId); }

  watts(deviceId: string): InverterWattClaim | undefined {
    const claim = this.claims.get(deviceId);
    return claim?.kind === 'watts' ? claim : undefined;
  }

  zeroExport(deviceId: string): InverterZeroExportClaim | undefined {
    const claim = this.claims.get(deviceId);
    return claim?.kind === 'zero_export' ? claim : undefined;
  }

  save(deviceId: string, claim: InverterClaim): void {
    this.store.save(deviceId, claim);
    this.claims.set(deviceId, claim);
  }

  forget(deviceId: string): void {
    this.store.remove(deviceId);
    this.claims.delete(deviceId);
    this.recovering.delete(deviceId);
  }
}
