import type { ChangeKind, ColumnChangeDto, FieldChangeDto, KeyChangeDto, ObjectChangeSummaryDto } from "@gptdba/core";
import { changeMessages as t } from "../../i18n/messages";

export const changeLabels: Record<ChangeKind, string> = { added: t.added, removed: t.removed, changed: t.changed };

export type ChangeLabels = Record<ChangeKind, string>;

export function ChangeBadge({ change, labels = changeLabels }: { change: ChangeKind; labels?: ChangeLabels }) {
  return <span className={`badge chg chg-${change}`}>{labels[change]}</span>;
}

/** What the detail panel needs; GPTWEB-23 (between collections) and GPTWEB-27 (between environments) both satisfy it. */
export interface ChangeDetailData {
  object: ObjectChangeSummaryDto;
  objectFields: FieldChangeDto[];
  columns: ColumnChangeDto[];
  keys: KeyChangeDto[];
  unchanged?: boolean;
}

const fieldLabel = (f: string) => t.fieldLabels[f] ?? f;
const val = (v: string | null) =>
  v === null ? (
    <span className="muted">{t.absent}</span>
  ) : v === "" ? (
    <code title={t.emptyString}>&apos;&apos;</code>
  ) : (
    <code>{v}</code>
  );

function FieldList({ fields }: { fields: FieldChangeDto[] }) {
  return (
    <ul className="plain chg-fields">
      {fields.map((f) => (
        <li key={f.field}>
          {fieldLabel(f.field)}: <span className="chg-old">{val(f.from)}</span> → <span className="chg-new">{val(f.to)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Field-level detail of one object between two collections: object fields, columns, keys and indexes. */
export function ChangeDetail({ data, labels = changeLabels }: { data: ChangeDetailData; labels?: ChangeLabels }) {
  if (data.unchanged) {
    // `object.change` is meaningless here: never badge it.
    return (
      <div className="chg-detail" data-testid="change-detail">
        <h2>{data.object.name}</h2>
        <p className="state muted">{t.none}</p>
      </div>
    );
  }
  const empty = data.objectFields.length === 0 && data.columns.length === 0 && data.keys.length === 0;
  return (
    <div className="chg-detail" data-testid="change-detail">
      <h2>
        {data.object.name} <ChangeBadge change={data.object.change} labels={labels} />
      </h2>
      {empty ? <p className="state muted">{t.noDetail}</p> : null}
      {data.objectFields.length > 0 ? (
        <section aria-label={t.objectFields}>
          <h3>{t.objectFields}</h3>
          <FieldList fields={data.objectFields} />
        </section>
      ) : null}
      {data.columns.length > 0 ? (
        <section aria-label={t.columns}>
          <h3>{t.columns}</h3>
          <table className="grid">
            <thead>
              <tr>
                <th>{t.colName}</th>
                <th>{t.changed}</th>
                <th>{t.definition}</th>
              </tr>
            </thead>
            <tbody>
              {data.columns.map((c) => (
                <tr key={c.name} className={`chg-row-${c.change}`}>
                  <td>{c.name}</td>
                  <td>
                    <ChangeBadge change={c.change} labels={labels} />
                  </td>
                  <td>{c.change === "changed" ? <FieldList fields={c.fields} /> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
      {data.keys.length > 0 ? (
        <section aria-label={t.keys}>
          <h3>{t.keys}</h3>
          <table className="grid">
            <thead>
              <tr>
                <th>{t.keyType}</th>
                <th>{t.keyName}</th>
                <th>{t.changed}</th>
                <th>{t.definition}</th>
              </tr>
            </thead>
            <tbody>
              {data.keys.map((k) => (
                <tr key={`${k.type}:${k.name}`} className={`chg-row-${k.change}`}>
                  <td>{t.keyTypeLabels[k.type] ?? k.type}</td>
                  <td>{k.name}</td>
                  <td>
                    <ChangeBadge change={k.change} labels={labels} />
                  </td>
                  <td>
                    {k.change === "changed" ? (
                      <>
                        <span className="chg-old">{val(k.from)}</span> → <span className="chg-new">{val(k.to)}</span>
                      </>
                    ) : (
                      val(k.change === "added" ? k.to : k.from)
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}
