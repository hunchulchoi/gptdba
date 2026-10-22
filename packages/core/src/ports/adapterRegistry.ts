import { InvalidArgumentError, UnknownAdapterError } from "../errors";
import { DatabaseAdapter } from "./databaseAdapter";

/** Adapters are first-class peers: a new database is a `register` call, not a change to core or UI. */
export class AdapterRegistry {
  private readonly adapters = new Map<string, DatabaseAdapter>();

  register(adapter: DatabaseAdapter): this {
    if (!adapter.id) {
      throw new InvalidArgumentError("Adapter id must not be empty");
    }
    if (this.adapters.has(adapter.id)) {
      throw new InvalidArgumentError(`Adapter "${adapter.id}" is already registered`);
    }
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  get(id: string): DatabaseAdapter | undefined {
    return this.adapters.get(id);
  }

  /** Like `get`, but a missing adapter is an error. */
  require(id: string): DatabaseAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      throw new UnknownAdapterError(id);
    }
    return adapter;
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  /** In registration order. */
  list(): DatabaseAdapter[] {
    return [...this.adapters.values()];
  }
}
