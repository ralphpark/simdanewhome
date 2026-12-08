import { ExternalLink } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { StaffOption } from "@shared/erp-schema";
import { formatValue, type Field, type FieldGroup, type FieldValue, type Values } from "./fields";

export function ReadGroup({ section, values, staff = [] }: { section: FieldGroup; values: Values; staff?: StaffOption[] }) {
  return <section className="erp-record-group" aria-label={section.title}>
    <h2>{section.title}</h2>
    <dl>{section.fields.map(field => {
      const raw = values[field.key];
      const empty = raw == null || raw === "" || (Array.isArray(raw) && !raw.length);
      const value = field.type === "staff" && !empty
        ? staff.find(person => person.id === raw)?.name ?? "기존 담당자" : formatValue(field.key, raw);
      return <div key={field.key}><dt>{field.label}</dt><dd className={empty ? "erp-value-empty" : undefined}>
        {field.type === "url" && typeof raw === "string" && /^https?:\/\//i.test(raw)
          ? <a href={raw} target="_blank" rel="noreferrer noopener">{value}<ExternalLink size={13} aria-label="새 창" /></a> : value}
      </dd></div>;
    })}</dl>
  </section>;
}

export function ErpForm({ sections, values, staff, edit, errors, disabled, onField }: {
  sections: FieldGroup[]; values: Values; staff: StaffOption[]; edit: boolean;
  errors: Record<string, string>; disabled: boolean; onField: (key: string, v: FieldValue) => void;
}) {
  function control(field: Field) {
    const { key, label, type } = field;
    const raw = values[key];
    const text = raw == null ? "" : String(raw);
    const staffName = staff.find(person => person.id === raw)?.name;
    const common = { id: "field-" + key, name: key, required: field.required, disabled, "aria-invalid": Boolean(errors[key]),
      "aria-describedby": [errors[key] && "error-" + key, field.hint && "hint-" + key].filter(Boolean).join(" ") || undefined };
    if (type === "select" || type === "staff") return <select {...common} value={text} onChange={event => onField(key, event.target.value || null)}>
      {!field.required && <option value="">{type === "staff" ? "지정 안 됨" : "미입력"}</option>}
      {type === "staff" ? <>{text && !staffName && <option value={text}>기존 담당자</option>}{staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</>
        : field.options?.map(choice => <option key={choice}>{choice}</option>)}</select>;
    if (type === "multi") {
      const chosen = Array.isArray(raw) ? raw : [];
      return <div role="group" id={common.id} tabIndex={-1} aria-label={label} aria-describedby={common["aria-describedby"]} className="erp-record-multi">{field.options?.map(value =>
        <button type="button" key={value} disabled={disabled || (key === "pg" && !chosen.includes(value) && chosen.length > 0
          && (value === "결제 없음" || chosen.includes("결제 없음")))} aria-pressed={chosen.includes(value)} onClick={() =>
          onField(key, chosen.includes(value) ? chosen.filter(item => item !== value) : [...chosen, value])}>{field.optionLabels?.[value] ?? value}</button>)}</div>;
    }
    if (type === "memo") return <Textarea {...common} value={text} onChange={e => onField(key, e.target.value || null)} />;
    return <Input {...common} value={text} type={type === "money" ? "number" : type === "business" ? "text" : type || "text"}
      min={type === "money" ? 0 : undefined} step={type === "money" ? 1 : undefined}
      inputMode={type === "business" ? "numeric" : undefined}
      onChange={e => onField(key, e.target.value === "" ? null : type === "money" ? Number(e.target.value) : e.target.value)} />;
  }
  if (!edit) return <div className="erp-record-groups">{sections.map(section =>
    <ReadGroup key={section.title} section={section} values={values} staff={staff} />)}</div>;
  return <div className="erp-record-editor">{sections.map(group => <section key={group.title}>
    <h2>{group.title}</h2><div className="erp-record-input-grid">{group.fields.map(field => <div key={field.key} className={field.type === "multi" || field.type === "memo" ? "field-wide" : ""}>
      <label htmlFor={"field-" + field.key}>{field.label}{field.required && <span aria-label="필수"> *</span>}</label>
      {control(field)}
      {field.hint && <small id={"hint-" + field.key}>{field.hint}</small>}
      {errors[field.key] && <p role="alert" className="field-error" id={"error-" + field.key}>{errors[field.key]}</p>}
    </div>)}</div></section>)}</div>;
}
