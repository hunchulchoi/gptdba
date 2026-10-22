import { ErdGraph } from "../domain/types";
import { MetadataStore } from "../store/metadataStore";

export class ErdService {
  constructor(private readonly store: MetadataStore) {}

  async aroundTable(tableId: string, depth = 1): Promise<ErdGraph> {
    return this.store.getTableNeighborhood(tableId, depth);
  }

  async schema(schemaId: string): Promise<ErdGraph> {
    return this.store.getSchemaGraph(schemaId);
  }
}
