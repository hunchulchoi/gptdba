import { SearchResult } from "../domain/types";
import { MetadataStore } from "../store/metadataStore";

export class SearchService {
  constructor(private readonly store: MetadataStore) {}

  async search(text: string, limit = 10): Promise<SearchResult[]> {
    return this.store.searchEntities({ text, limit });
  }
}
