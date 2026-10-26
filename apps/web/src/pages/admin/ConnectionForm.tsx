import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { ConnectionWriteBody, ConnectionDto } from "../../api/endpoints";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { adminMessages as t } from "../../i18n/messages";
import { useAdapters } from "../../adminQueries";
import { reasonOf } from "./errors";
import { AdapterIcon } from "../../components/AdapterIcon";

type OptionType = "string" | "number" | "boolean";
interface OptionRow {
  key: string;
  type: OptionType;
  value: string;
}

/** Primitive options become editable rows; everything else (e.g. `indexExclusions`) is kept untouched. */
function splitOptions(options: Record<string, unknown> | undefined): { rows: OptionRow[]; hidden: Record<string, unknown> } {
  const rows: OptionRow[] = [];
  const hidden: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options ?? {})) {
    if (typeof value === "string") rows.push({ key, type: "string", value });
    else if (typeof value === "number") rows.push({ key, type: "number", value: String(value) });
    else if (typeof value === "boolean") rows.push({ key, type: "boolean", value: String(value) });
    else hidden[key] = value;
  }
  return { rows, hidden };
}

function buildOptions(rows: OptionRow[], hidden: Record<string, unknown>): { options?: Record<string, unknown>; error?: string } {
  const options: Record<string, unknown> = { ...hidden };
  const seen = new Set(Object.keys(hidden));
  for (const row of rows) {
    const key = row.key.trim();
    if (key === "") return { error: t.optionKeyEmpty };
    if (seen.has(key)) return { error: t.optionDuplicate(key) };
    seen.add(key);
    if (row.type === "number") {
      const n = Number(row.value);
      if (row.value.trim() === "" || !Number.isFinite(n)) return { error: t.optionNotNumber(key) };
      options[key] = n;
    } else if (row.type === "boolean") {
      options[key] = row.value === "true";
    } else {
      options[key] = row.value;
    }
  }
  return { options };
}

/** Key-order independent JSON, to compare option objects. */
function stable(value: Record<string, unknown> | undefined): string {
  return JSON.stringify(Object.entries(value ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export interface ConnectionFormProps {
  /** Undefined = create. */
  initial?: ConnectionDto;
  onSaved(saved: ConnectionDto): void;
}

export function ConnectionForm({ initial, onSaved }: ConnectionFormProps) {
  const { api } = useEnv();
  const client = useQueryClient();
  const adapters = useAdapters();
  const editing = initial !== undefined;
  const split = splitOptions(initial?.options);
  // `indexExclusions` belongs to the exclusions tab; this form never writes it.
  const { indexExclusions: _kept, ...hiddenSansExclusions } = split.hidden;
  void _kept;
  const [adapterId, setAdapterId] = useState(initial?.adapterId ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [host, setHost] = useState(initial?.host ?? "");
  // null = "use the adapter's default port"
  const [port, setPort] = useState<string | null>(initial ? String(initial.port) : null);
  const [databaseName, setDatabaseName] = useState(initial?.databaseName ?? "");
  const [username, setUsername] = useState(initial?.username ?? "");
  const [password, setPassword] = useState("");
  const [changePassword, setChangePassword] = useState(false);
  const [rows, setRows] = useState<OptionRow[]>(split.rows);
  const [hidden] = useState(hiddenSansExclusions);
  const [original] = useState(() => stable(buildOptions(split.rows, hiddenSansExclusions).options));
  const [formError, setFormError] = useState<string | undefined>();
  const [savedAt, setSavedAt] = useState(false);

  // The password never travels as a mutation variable: variables live in the MutationCache.
  const secret = useRef<string | undefined>(undefined);
  const save = useMutation({
    gcTime: 0,
    mutationFn: (body: ConnectionWriteBody) => {
      const full = secret.current === undefined ? body : { ...body, password: secret.current };
      return initial ? api.updateConnection(initial.id, full) : api.createConnection(full);
    },
    onSettled: () => {
      secret.current = undefined;
    },
    onSuccess: async (saved) => {
      await Promise.all([client.invalidateQueries({ queryKey: ["connections"] }), client.invalidateQueries({ queryKey: ["conn", saved.id, "info"] }), client.invalidateQueries({ queryKey: ["me"] })]);
      setSavedAt(true);
      setPassword("");
      setChangePassword(false);
      onSaved(saved);
    },
  });

  // Probes the typed settings of a connection that is not saved yet; the password is kept out of the mutation variables.
  const testSecret = useRef<string | undefined>(undefined);
  const draftTest = useMutation({
    gcTime: 0,
    mutationFn: (body: Omit<ConnectionWriteBody, "name">) => api.testDraftConnection(testSecret.current === undefined ? body : { ...body, password: testSecret.current }),
    onSettled: () => {
      testSecret.current = undefined;
    },
  });

  if (adapters.isPending) return <Loading />;
  if (adapters.isError) return <QueryError error={adapters.error} onRetry={() => void adapters.refetch()} />;
  const list = adapters.data.adapters;
  const effectiveId = adapterId || list[0]?.id || "";
  const adapter = list.find((a) => a.id === effectiveId);
  const portText = port ?? (adapter ? String(adapter.defaultPort) : "");
  const dbLabel = adapter?.databaseLabel ?? "데이터베이스";

  const onAdapter = (id: string) => {
    const old = list.find((a) => a.id === effectiveId);
    setAdapterId(id);
    // A port still equal to the previous adapter's default follows the new adapter.
    if (port === null || (old && Number(port) === old.defaultPort)) setPort(null);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setSavedAt(false);
    const portNumber = Number(portText);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      setFormError(t.portInvalid);
      return;
    }
    const built = buildOptions(rows, hidden);
    if (built.error) {
      setFormError(built.error);
      return;
    }
    setFormError(undefined);
    const body: ConnectionWriteBody = { name: name.trim(), adapterId: effectiveId, host: host.trim(), port: portNumber, databaseName: databaseName.trim(), username: username.trim() };
    // On edit, options are sent only when the editor changed them (the stored exclusions stay as they are).
    if (!editing || stable(built.options) !== original) body.options = built.options;
    // Write-only secret: sent on create when typed, on edit only after [바꾸기] with a value.
    secret.current = password !== "" && (!editing || changePassword) ? password : undefined;
    save.mutate(body);
  };

  const runTest = () => {
    const portNumber = Number(portText);
    if (host.trim() === "" || databaseName.trim() === "" || username.trim() === "") {
      setFormError(t.testNeedsFields);
      return;
    }
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      setFormError(t.portInvalid);
      return;
    }
    const built = buildOptions(rows, hidden);
    if (built.error) {
      setFormError(built.error);
      return;
    }
    setFormError(undefined);
    testSecret.current = password !== "" ? password : undefined;
    const hasOptions = built.options !== undefined && Object.keys(built.options).length > 0;
    draftTest.mutate({ adapterId: effectiveId, host: host.trim(), port: portNumber, databaseName: databaseName.trim(), username: username.trim(), ...(hasOptions ? { options: built.options } : {}) });
  };

  const setRow = (i: number, patch: Partial<OptionRow>) => setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const reason = reasonOf(save.error);

  return (
    <form className="adminform" onSubmit={submit}>
      <label>
        {t.adapter} <AdapterIcon adapterId={effectiveId} />
        <select value={effectiveId} onChange={(e) => onAdapter(e.target.value)}>
          {list.map((a) => (
            <option key={a.id} value={a.id}>
              {a.displayName}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.name}
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} required />
      </label>
      <label>
        {t.host}
        <input value={host} onChange={(e) => setHost(e.target.value)} maxLength={255} required />
      </label>
      <label>
        {t.port}
        <input type="number" min={1} max={65535} value={portText} onChange={(e) => setPort(e.target.value)} required />
      </label>
      <label>
        {dbLabel}
        <input value={databaseName} onChange={(e) => setDatabaseName(e.target.value)} maxLength={255} required />
      </label>
      <label>
        {t.username}
        <input value={username} onChange={(e) => setUsername(e.target.value)} maxLength={255} autoComplete="off" required />
      </label>
      {editing && !changePassword ? (
        <div className="field">
          <span>{t.password}</span>{" "}
          <span className="badge">{initial.hasPassword ? t.passwordSet : t.passwordNone}</span>{" "}
          <button type="button" onClick={() => setChangePassword(true)}>
            {t.passwordChange}
          </button>
        </div>
      ) : (
        <div className="field">
          <label>
            {editing ? t.passwordNew : t.password}
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" maxLength={1024} />
          </label>
          {editing ? (
            <button
              type="button"
              onClick={() => {
                setChangePassword(false);
                setPassword("");
              }}
            >
              {t.passwordKeep}
            </button>
          ) : null}
        </div>
      )}
      <fieldset>
        <legend>{t.options}</legend>
        {rows.map((r, i) => (
          <div key={i} className="form-actions">
            <input aria-label={t.optionKey(i + 1)} value={r.key} onChange={(e) => setRow(i, { key: e.target.value })} />
            <select aria-label={t.optionType(i + 1)} value={r.type} onChange={(e) => setRow(i, { type: e.target.value as OptionType, value: e.target.value === "boolean" ? "true" : "" })}>
              <option value="string">{t.optionTypeString}</option>
              <option value="number">{t.optionTypeNumber}</option>
              <option value="boolean">{t.optionTypeBoolean}</option>
            </select>
            {r.type === "boolean" ? (
              <select aria-label={t.optionValue(i + 1)} value={r.value} onChange={(e) => setRow(i, { value: e.target.value })}>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : (
              <input aria-label={t.optionValue(i + 1)} value={r.value} onChange={(e) => setRow(i, { value: e.target.value })} />
            )}
            <button type="button" onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}>
              {t.optionRemove(i + 1)}
            </button>
          </div>
        ))}
        <button type="button" onClick={() => setRows((prev) => [...prev, { key: "", type: "string", value: "" }])}>
          {t.optionAdd}
        </button>
        {Object.keys(hidden).length > 0 ? <p className="muted">{t.hiddenOptions}</p> : null}
      </fieldset>
      <p className="form-actions">
        {!editing ? (
          <>
            <button type="button" onClick={runTest} disabled={draftTest.isPending}>
              {draftTest.isPending ? t.testing : t.testButton}
            </button>
            <span className="muted">{t.testDraftNote}</span>
          </>
        ) : null}
        <button type="submit" disabled={save.isPending}>
          {t.save}
        </button>
      </p>
      {!editing && draftTest.isSuccess ? (
        <p data-testid="test-result" className={draftTest.data.ok ? "state-ok" : "state-error"} role="status">
          {draftTest.data.ok ? t.testOk : t.testFail}
          {` · ${draftTest.data.latencyMs}ms`}
          {draftTest.data.ok && draftTest.data.serverVersion ? ` · ${draftTest.data.serverVersion}` : ""}
          {draftTest.data.ok ? "" : ` · ${draftTest.data.message}`}
        </p>
      ) : null}
      {!editing && draftTest.isError ? (
        <p data-testid="test-result" role="alert" className="state-error">
          {reasonOf(draftTest.error) ?? t.testError}
        </p>
      ) : null}
      {formError ? (
        <p role="alert" className="state-error">
          {formError}
        </p>
      ) : null}
      {save.isError ? (
        <p role="alert" className="state-error">
          {t.saveFailed}
          {reason ? `: ${reason}` : ""}
        </p>
      ) : null}
      {savedAt && !save.isError && editing ? <p role="status">{t.saved}</p> : null}
    </form>
  );
}
