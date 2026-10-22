import { AuthUser } from "@gptdba/core";
import { describe, expect, it } from "vitest";
import { UserAdminService } from "../src/services/userAdminService";
import { PostgresPermissionService } from "../src/store/postgres/postgresPermissionService";
import { PostgresUserRepository } from "../src/store/postgres/postgresUserRepository";
import { hasTestDatabase, migratedSchema } from "./support/pgTestDb";

(hasTestDatabase ? describe : describe.skip)("last-admin protection across PostgreSQL connections", () => {
  it("many concurrent mutual demotions from independent service instances leave exactly one admin", async () => {
    const t = await migratedSchema({ max: 12 });
    try {
      const schema = { schema: t.schema };
      const services = Array.from({ length: 4 }, () => new UserAdminService({ users: new PostgresUserRepository(t.pool, schema), permissions: new PostgresPermissionService(t.pool, schema) }));
      const repo = new PostgresUserRepository(t.pool, schema);
      const admins = await Promise.all(["pg.a", "pg.b", "pg.c", "pg.d"].map((login) => repo.create({ login, passwordHash: null, isSystemAdmin: true })));
      const actor = (i: number): AuthUser => ({ id: admins[i].id, login: admins[i].login, displayName: admins[i].login, isSystemAdmin: true });
      // everyone demotes the next one at once; whatever interleaving, at least one admin must survive and at least one call must fail
      const results = await Promise.allSettled(admins.map((_, i) => services[i].update(actor(i), admins[(i + 1) % 4].id, { isSystemAdmin: false })));
      expect(await repo.countActiveSystemAdmins()).toBeGreaterThanOrEqual(1);
      expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(1);
      for (const r of results) {
        if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      // two admins left, two concurrent demotions of each other: exactly one wins
      const [x, y] = (await repo.list()).filter((u) => u.isSystemAdmin);
      if (y) {
        const as = (u: { id: string; login: string }): AuthUser => ({ id: u.id, login: u.login, displayName: u.login, isSystemAdmin: true });
        const pair = await Promise.allSettled([services[0].update(as(x), y.id, { disabled: true }), services[1].update(as(y), x.id, { disabled: true })]);
        expect(pair.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(await repo.countActiveSystemAdmins()).toBe(1);
      }
    } finally {
      await t.drop();
    }
  });
});
