/** Personal favorites (GPTWEB-17 §8.1 decision 3): per user and connection, keyed by object id like overlays. */
export interface FavoriteRepository {
  /** Idempotent. */
  addFavorite(connectionId: string, userId: string, objectId: string): Promise<void>;
  /** Idempotent. */
  removeFavorite(connectionId: string, userId: string, objectId: string): Promise<void>;
  /** Object ids, oldest favorite first. */
  listFavorites(connectionId: string, userId: string): Promise<string[]>;
}
