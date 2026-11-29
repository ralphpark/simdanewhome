import { ExternalLink } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { StaffOption } from "@shared/erp-schema";
import { formatValue, type Field, type FieldGroup, type FieldValue, type Values } from "./fields";

export function ErpForm({ sections, values, staff, edit, errors, disabled, onField }: {
  sections: FieldGroup[]; values: Values; staff: StaffOption[]; edit: boolean;
  errors: Record<string, string>; disabled: boolean; onField: (key: string, v: FieldValue) => void;
}) {
  function control(field: Field) {
    const { key, label, type } = field;
    const raw = values[key];
    const text = raw == null ? "" : String(raw);
    const staffName = staff.find(person => person.id === raw)?.name;
    if (!edit) {
      if (type === "url" && /^https?:\/\//i.test(text)) return <a href={text} target="_blank" rel="noreferrer noopener">{text}<ExternalLink size={14} aria-label="새 창" /></a>;
      return <div className="erp-read-value">{type === "staff" && text ? staffName ?? "기존 담당자" : formatValue(key, raw)}</div>;
    }
    const common = { id: "field-" + key, name: key, required: field.required, disabled, "aria-invalid": Boolean(errors[key]),
      "aria-describedby": [errors[key] && "error-" + key, field.hint && "hint-" + key].filter(Boolean).join(" ") || undefined };
    if (type === "select" || type === "staff") return <select {...common} value={text} onChange={event => onField(key, event.target.value || null)}>
      {!field.required && <option value="">미지정</option>}
      {type === "staff" ? <>{text && !staffName && <option value={text}>기존 담당자</option>}{staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</>
        : field.options?.map(choice => <option key={choice}>{choice}</option>)}</select>;
    if (type === "multi") {
      const chosen = Array.isArray(raw) ? raw : [];
      return <div role="group" aria-label={label} aria-describedby={common["aria-describedby"]} className="erp-multi">{field.options?.map(value =>
        <button type="button" key={value} disabled={disabled} aria-pressed={chosen.includes(value)} onClick={() =>
          onField(key, chosen.includes(value) ? chosen.filter(item => item !== value) : [...chosen, value])}>{value}</button>)}</div>;
    }
    if (type === "memo") return <Textarea {...common} value={text} onChange={e => onField(key, e.target.value || null)} />;
    return <Input {...common} value={text} type={type === "money" ? "number" : type === "business" ? "text" : type || "text"}
      min={type === "money" ? 0 : undefined} step={type === "money" ? 1 : undefined}
      inputMode={type === "business" ? "numeric" : undefined}
      onChange={e => onField(key, e.target.value === "" ? null : type === "money" ? Number(e.target.value) : e.target.value)} />;
  }
  return <div className="erp-form">{sections.map(group => <section className="panel erp-field-group" key={group.title}><h2>{group.title}</h2>
    <div className="erp-field-grid">{group.fields.map(field => <div key={field.key} className={field.type === "multi" || field.type === "memo" ? "field-wide" : ""}>
      <label htmlFor={edit ? "field-" + field.key : undefined}>{field.label}{edit && field.required && <span aria-label="필수"> *</span>}</label>
      {control(field)}
      {edit && field.hint && <small id={"hint-" + field.key}>{field.hint}</small>}
      {edit && errors[field.key] && <p role="alert" className="field-error" id={"error-" + field.key}>{errors[field.key]}</p>}
    </div>)}</div></section>)}</div>;
}
