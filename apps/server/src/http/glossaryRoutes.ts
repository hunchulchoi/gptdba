import multipart from "@fastify/multipart";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthUser, GlossaryDomainWriteDto, GlossaryRepository, GlossaryTermWriteDto, GlossaryWordWriteDto, UnauthenticatedError } from "@gptdba/core";
import { HttpApiError } from "./httpError";
import { GlossaryService, MAX_IMPORT_BYTES } from "../services/glossaryService";
import type { GlossaryCsvKind } from "../services/glossaryFiles";
import type { AuthDeps } from "./authRoutes";

const API = "/api/v1/glossary";
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const uuid = { type: "string", pattern: UUID } as const;
const idParams = { type: "object", properties: { id: uuid } } as const;
const expectedVersion = { type: "integer", minimum: 1 } as const;
const optionalCount = { type: ["integer", "null"], minimum: 0, maximum: 1_000_000 } as const;
const text = (max: number) => ({ type: "string", maxLength: max }) as const;
// Shape only; the values (lengths, characters, uniqueness) are judged by the glossary itself and answer 400 with a reason.
const wordProperties = {
  name: text(1000),
  abbreviation: text(200),
  englishName: text(1000),
  description: text(10_000),
  synonyms: { type: "array", maxItems: 200, items: text(200) },
  isClassWord: { type: "boolean" },
} as const;
const domainProperties = { name: text(1000), group: text(1000), dataType: text(200), length: optionalCount, scale: optionalCount, description: text(10_000) } as const;
const termProperties = { name: text(1000), columnName: text(2100), wordIds: { type: "array", maxItems: 100, items: uuid }, domainId: { type: ["string", "null"], pattern: UUID }, description: text(10_000) } as const;

const deleteQuery = { type: "object", additionalProperties: false, properties: { expectedVersion: { type: "string", pattern: "^[0-9]{1,9}$" } } } as const;

export interface GlossaryApiDeps {
  glossary: GlossaryRepository;
}

/**
 * Team glossary routes (GPTWEB-28 §1-2). Not connection routes: no `config.access`, so an API token is refused by the
 * token scope (fail closed) and an enrollment session by the passkey gate. Reads need a session; writes need a system
 * admin (the service checks).
 */
export function registerGlossaryRoutes(app: FastifyInstance, _auth: AuthDeps, deps: GlossaryApiDeps): GlossaryService {
  const service = new GlossaryService({ glossary: deps.glossary });
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const id = (request: FastifyRequest): string => (request.params as { id: string }).id.toLowerCase();
  const expected = (request: FastifyRequest): number | undefined => {
    const value = (request.query as { expectedVersion?: string }).expectedVersion;
    return value === undefined ? undefined : Number(value);
  };
  const lowerIds = <T extends { wordIds?: string[]; domainId?: string | null }>(body: T): T => ({
    ...body,
    ...(body.wordIds === undefined ? {} : { wordIds: body.wordIds.map((value) => value.toLowerCase()) }),
    ...(typeof body.domainId === "string" ? { domainId: body.domainId.toLowerCase() } : {}),
  });

  app.get(API, async (request) => service.get(actor(request)));

  // ── words ─────────────────────────────────────────────────────────────────
  app.post(`${API}/words`, { schema: { body: { type: "object", required: ["name", "abbreviation"], additionalProperties: false, properties: wordProperties } } }, async (request, reply) =>
    reply.code(201).send(await service.createWord(actor(request), request.body as GlossaryWordWriteDto)),
  );
  app.put(
    `${API}/words/:id`,
    { schema: { params: idParams, body: { type: "object", required: ["name", "abbreviation", "expectedVersion"], additionalProperties: false, properties: { ...wordProperties, expectedVersion } } } },
    async (request) => service.updateWord(actor(request), id(request), request.body as GlossaryWordWriteDto & { expectedVersion: number }),
  );
  app.delete(`${API}/words/:id`, { schema: { params: idParams, querystring: deleteQuery } }, async (request, reply) => {
    await service.deleteWord(actor(request), id(request), expected(request));
    return reply.code(204).send();
  });

  // ── domains ───────────────────────────────────────────────────────────────
  app.post(`${API}/domains`, { schema: { body: { type: "object", required: ["name", "dataType"], additionalProperties: false, properties: domainProperties } } }, async (request, reply) =>
    reply.code(201).send(await service.createDomain(actor(request), request.body as GlossaryDomainWriteDto)),
  );
  app.put(
    `${API}/domains/:id`,
    { schema: { params: idParams, body: { type: "object", required: ["name", "dataType", "expectedVersion"], additionalProperties: false, properties: { ...domainProperties, expectedVersion } } } },
    async (request) => service.updateDomain(actor(request), id(request), request.body as GlossaryDomainWriteDto & { expectedVersion: number }),
  );
  app.delete(`${API}/domains/:id`, { schema: { params: idParams, querystring: deleteQuery } }, async (request, reply) => {
    await service.deleteDomain(actor(request), id(request), expected(request));
    return reply.code(204).send();
  });

  // ── terms ─────────────────────────────────────────────────────────────────
  app.post(`${API}/terms`, { schema: { body: { type: "object", required: ["name", "wordIds"], additionalProperties: false, properties: termProperties } } }, async (request, reply) =>
    reply.code(201).send(await service.createTerm(actor(request), lowerIds(request.body as GlossaryTermWriteDto))),
  );
  app.put(
    `${API}/terms/:id`,
    { schema: { params: idParams, body: { type: "object", required: ["name", "wordIds", "expectedVersion"], additionalProperties: false, properties: { ...termProperties, expectedVersion } } } },
    async (request) => service.updateTerm(actor(request), id(request), lowerIds(request.body as GlossaryTermWriteDto & { expectedVersion: number })),
  );
  app.delete(`${API}/terms/:id`, { schema: { params: idParams, querystring: deleteQuery } }, async (request, reply) => {
    await service.deleteTerm(actor(request), id(request), expected(request));
    return reply.code(204).send();
  });

  // ── files ─────────────────────────────────────────────────────────────────
  app.get(`${API}/template.xlsx`, async (request, reply) => {
    actor(request);
    const file = await service.template();
    return reply.header("Cache-Control", "no-store").header("Content-Disposition", file.contentDisposition).type(file.contentType).send(file.body);
  });

  app.get(
    `${API}/export`,
    { schema: { querystring: { type: "object", additionalProperties: false, required: ["format"], properties: { format: { type: "string", enum: ["xlsx", "csv"] }, kind: { type: "string", enum: ["words", "domains", "terms"] } } } } },
    async (request, reply) => {
      const query = request.query as { format: "xlsx" | "csv"; kind?: GlossaryCsvKind };
      const file = await service.export(actor(request), query);
      return reply.header("Cache-Control", "no-store").header("Content-Disposition", file.contentDisposition).type(file.contentType).send(file.body);
    },
  );

  // Multipart is registered for this scope only: the other routes keep their JSON-only parsing.
  void app.register(async (scope) => {
    await scope.register(multipart, { limits: { fileSize: MAX_IMPORT_BYTES, files: 1, fields: 0, parts: 2, headerPairs: 20 } });
    scope.post(
      `${API}/import`,
      {
        // The whole body, not just the file: the file limit (5 MB) is enforced by the multipart parser.
        bodyLimit: MAX_IMPORT_BYTES + 64 * 1024,
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: { mode: { type: "string", enum: ["merge", "replace"] }, dryRun: { type: "string", enum: ["true", "false"] }, kind: { type: "string", enum: ["words", "domains", "terms"] } },
          },
        },
      },
      async (request) => {
        const user = actor(request);
        service.assertAdmin(user); // before reading a single byte of the upload
        if (!request.isMultipart()) {
          throw new HttpApiError(400, "BAD_FILE", "Send the file as multipart/form-data (field name: file)");
        }
        const query = request.query as { mode?: "merge" | "replace"; dryRun?: "true" | "false"; kind?: GlossaryCsvKind };
        let part;
        try {
          part = await request.file();
        } catch (error) {
          throw tooLarge(error) ?? error;
        }
        if (!part || part.fieldname !== "file") {
          throw new HttpApiError(400, "BAD_FILE", "Send the file in the form field named file");
        }
        let data: Buffer;
        try {
          data = await part.toBuffer();
        } catch (error) {
          throw tooLarge(error) ?? error;
        }
        const dryRun = query.dryRun === "true";
        const result = await service.import(user, { filename: part.filename, data }, { mode: query.mode ?? "merge", dryRun, ...(query.kind === undefined ? {} : { kind: query.kind }) });
        request.auditExtra = {
          format: part.filename.toLowerCase().endsWith(".xlsx") ? "xlsx" : "csv",
          count: dryRun || result.errors.length > 0 ? 0 : result.added.words + result.added.domains + result.added.terms + result.updated.words + result.updated.domains + result.updated.terms + result.removed.words + result.removed.domains + result.removed.terms,
        };
        return result;
      },
    );
  });
  return service;
}

function tooLarge(error: unknown): HttpApiError | undefined {
  const code = (error as { code?: string } | null)?.code;
  if (code === "FST_REQ_FILE_TOO_LARGE") {
    return new HttpApiError(413, "FILE_TOO_LARGE", "The file is larger than 5 MB");
  }
  if (code === "FST_FILES_LIMIT" || code === "FST_PARTS_LIMIT" || code === "FST_FIELDS_LIMIT") {
    return new HttpApiError(400, "BAD_FILE", "Send exactly one file");
  }
  return undefined;
}
