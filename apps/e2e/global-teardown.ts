import { cleanupFromState } from "./support/cleanup";

export default async function globalTeardown(): Promise<void> {
  await cleanupFromState();
}
