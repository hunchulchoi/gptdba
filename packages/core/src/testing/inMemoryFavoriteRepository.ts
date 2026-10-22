import { FavoriteRepository } from "../ports/favoriteRepository";

/** Reference FavoriteRepository: per (connection, user), insertion-ordered, idempotent. */
export class InMemoryFavoriteRepository implements FavoriteRepository {
  private readonly lists = new Map<string, Set<string>>();

  private key(connectionId: string, userId: string): string {
    return `${connectionId}\u0000${userId}`;
  }

  async addFavorite(connectionId: string, userId: string, objectId: string): Promise<void> {
    const key = this.key(connectionId, userId);
    const set = this.lists.get(key) ?? new Set<string>();
    set.add(objectId);
    this.lists.set(key, set);
  }

  async removeFavorite(connectionId: string, userId: string, objectId: string): Promise<void> {
    this.lists.get(this.key(connectionId, userId))?.delete(objectId);
  }

  async listFavorites(connectionId: string, userId: string): Promise<string[]> {
    return [...(this.lists.get(this.key(connectionId, userId)) ?? [])];
  }
}
