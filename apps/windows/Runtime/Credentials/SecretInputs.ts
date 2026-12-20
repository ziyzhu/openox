import { randomUUID } from "node:crypto";

type SecretInput = { scope: string; serviceID: string; destination?: string; value: string };
export type SecretInputReference = { $secret: string; field?: string };
export type SecretScope = { id: string; check: () => void };

export class SecretInputs {
  private readonly entries = new Map<string, SecretInput>();

  add(value: string, serviceID: string, scope: string, destination?: string): SecretInputReference {
    const key = "ox.input." + randomUUID();
    this.entries.set(key, { scope, serviceID, destination, value });
    return { $secret: key };
  }

  resolve(reference: SecretInputReference, serviceID: string, scope: string, destination?: string) {
    const entry = this.entries.get(reference.$secret);
    if (reference.field !== undefined || entry?.scope !== scope || entry.serviceID !== serviceID || entry.destination !== destination) {
      throw new Error("This one-time input is unavailable to the current action.");
    }
    return entry.value;
  }

  clear(scope: string) {
    for (const [key, value] of this.entries) if (value.scope === scope) this.entries.delete(key);
  }

  close() { this.entries.clear(); }
}
