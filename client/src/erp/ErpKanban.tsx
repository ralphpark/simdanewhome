import { type ReactNode, useId, useState } from "react";
import { Busy, Failure } from "./components";

type Props<S extends string, R extends { id: string; stage: S }> = {
  stages: readonly S[];
  labels: Record<S, string>;
  rows: R[];
  render: (row: R) => ReactNode;
  moves: (row: R) => readonly S[];
  onMove: (row: R, stage: S) => void;
  loading: boolean;
  error?: unknown;
  retry: () => void;
  selected: S;
  select: (stage: S) => void;
  busy?: boolean;
  noun?:string;
};
export function ErpKanban<S extends string, R extends { id: string; stage: S }>(p: Props<S, R>) {
  const prefix = useId(), [menu, setMenu] = useState(""), [drag, setDrag] = useState("");
  if (p.loading) return <Busy />;
  if (p.error) return <Failure error={p.error} retry={p.retry} />;
  return (
    <div className="crm-board">
      <div className="crm-stage-tabs" role="group" aria-label={(p.noun??"기회")+" 단계"}>
        {p.stages.map((stage) => (
          <button
            key={stage}
            type="button"
            aria-pressed={stage === p.selected}
            onClick={() => p.select(stage)}
          >
            {p.labels[stage]} {p.rows.filter((row) => row.stage === stage).length}
          </button>
        ))}
      </div>
      <div className="crm-columns">
        {p.stages.map((stage) => {
          const cards = p.rows.filter((r) => r.stage === stage);
          const dragged = p.rows.find((r) => r.id === drag);
          const drop = dragged && !p.busy && p.moves(dragged).includes(stage);
          return (
            <section
              key={stage}
              aria-label={p.labels[stage]}
              className="crm-column"
              data-selected={stage === p.selected}
              data-drop={!!drop}
              onDragOver={(e) => {
                if (drop) e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drop && dragged && e.dataTransfer.getData("text/plain") === dragged.id) {
                  setMenu("");
                  p.onMove(dragged, stage);
                }
                setDrag("");
              }}
            >
              <h2>
                {p.labels[stage]} <span>{cards.length}</span>
              </h2>
              {cards.map((row) => (
                <article
                  key={row.id}
                  className="crm-card"
                  data-card-for={row.id} tabIndex={-1}
                  draggable={!p.busy && !!p.moves(row).length}
                  onDragStart={(e) => {
                    e.dataTransfer.setData("text/plain", row.id);
                    e.dataTransfer.effectAllowed = "move";
                    setDrag(row.id);
                  }}
                  onDragEnd={() => setDrag("")}
                >
                  {p.render(row)}
                  {!!p.moves(row).length && (
                    <>
                      <button
                        type="button"
                        disabled={p.busy}
                        data-move-for={row.id}
                        aria-expanded={menu === row.id}
                        aria-controls={prefix + row.id}
                        onClick={() => setMenu(menu === row.id ? "" : row.id)}
                      >
                        단계 이동
                      </button>
                      {menu === row.id && (
                        <div className="crm-moves" id={prefix + row.id}>
                          {p.moves(row).map((s) => (
                            <button
                              key={s}
                              type="button"
                              onClick={() => {
                                setMenu("");
                                p.onMove(row, s);
                              }}
                            >
                              {p.labels[s]}
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </article>
              ))}
              {!cards.length && <p className="crm-empty">{p.noun ? "등록된 "+p.noun+" 없음" : "이 단계에 기회가 없습니다."}</p>}
            </section>
          );
        })}
      </div>
    </div>
  );
}
