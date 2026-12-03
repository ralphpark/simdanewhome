"use strict";
let token = location.hash.slice(1);

const content = document.querySelector("#content"), notice = document.querySelector("#notice");
let csrf = "", viewId = "", busy = false, pdfUrl = "";
function clearPdf() {
  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
  pdfUrl = "";
}
addEventListener("pagehide", clearPdf);
function api(action) {
  return "/api/erp/sign/" + action + (viewId ? "?v=" + encodeURIComponent(viewId) : "");
}
async function showPdf(kind) {
  const box = document.querySelector("#pdf"), completed = kind === "completed";
  box.textContent = "PDF를 준비하고 있습니다.";
  try {
    const response = await fetch(api(kind), {
      headers: { "X-Sign-CSRF": csrf },
      credentials: "same-origin",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw Error();
    const blob = await response.blob();
    if (!box.isConnected) return;
    clearPdf();
    pdfUrl = URL.createObjectURL(blob);
    const open = document.createElement("a"), download = document.createElement("a");
    open.href = download.href = pdfUrl;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    const title = completed ? "완료본" : "견적 원본";
    open.textContent = title + " PDF 보기";
    download.textContent = title + " PDF 내려받기";
    download.download = completed ? "signed.pdf" : "quote.pdf";
    box.replaceChildren(open, " · ", download);
    if (completed) {
      setTimeout(() => {
        clearPdf();
        box.textContent = "완료본 다운로드 시간이 지났습니다.";
      }, 600000);
    }
  } catch {
    if (!box.isConnected) return;
    const retry = document.createElement("button");
    retry.textContent = "PDF 다시 받기";
    retry.onclick = () => showPdf(kind);
    box.replaceChildren("PDF를 받을 수 없습니다. ", retry);
  }
}
async function post(action, body) {
  const res = await fetch(api(action), {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", "X-Sign-CSRF": csrf },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.message || "서명 요청을 처리할 수 없습니다.");
  return data;
}
async function run(fn) {
  if (busy) return;
  busy = true;
  notice.textContent = "처리 중입니다.";
  try {
    await fn();
  } catch (e) {
    notice.textContent = e.message;
  } finally {
    busy = false;
  }
}
document.querySelector("#open").onclick = () =>
  run(async () => {
    const v = await post("view", { token });
    token = "";
    history.replaceState(null, "", location.pathname);
    viewId = v.viewId;
    csrf = v.csrf;
    notice.textContent = "";
    document.querySelector("h1").textContent = v.title;
    content.innerHTML = `<p id="meta"></p><ul id="items"></ul><p id="terms"></p><p id="pdf"></p>
  <form><h2>서명자 정보</h2><label>이름<input name="name" autocomplete="name" required maxlength="80"></label>
  <label>소속·직위<input name="capacity" required maxlength="80"></label><fieldset><legend>서명 방식</legend>
  <label><input type="radio" name="method" value="draw" checked>손으로 서명</label>
  <label><input type="radio" name="method" value="typed">이름 입력으로 서명</label></fieldset>
  <div id="drawing"><canvas aria-label="손가락이나 마우스로 서명하세요. 어렵다면 이름 입력을 선택하세요." role="img"></canvas>
  <button type="button" id="clear">지우기</button></div><label id="typing" hidden>서명자 이름을 다시 입력<input name="typed" maxlength="80"></label>
  <h2>개인정보 및 동의</h2><p id="privacy"></p><label><input required type="checkbox" name="consent"><span id="consent"></span></label>
  <button class="primary" type="submit">동의하고 서명 제출</button></form>
  <details><summary>서명 거절</summary><label>사유<select id="reason"><option>조건 조정 요청</option><option>기관 지정 절차 필요</option><option>계약 진행 중단</option><option>기타</option></select></label>
  <p id="procedure" role="status" hidden>메일에 회신해 담당자에게 알려 주세요.</p><label><input id="confirmDecline" type="checkbox">이 견적의 서명을 거절합니다.</label><button id="decline">거절 확정</button></details>`;
    const form = content.querySelector("form"),
      el = form.elements,
      canvas = form.querySelector("canvas"),
      ctx = canvas.getContext("2d");
    void showPdf("original");
    const reason = document.querySelector("#reason");
    reason.onchange = () => {
      document.querySelector("#procedure").hidden = reason.value !== "기관 지정 절차 필요";
    };
    const terms = v.terms;
    document.querySelector("#meta").textContent = v.quoteNo + " · " + v.revision + "판 · 유효일 " + v.validUntil +
      " · " + (v.serviceKind === "monthly" ? "월 합계 " : "총액 ") + v.total.toLocaleString("ko-KR") + "원";
    for (const line of v.lines) {
      const li = document.createElement("li");
      li.textContent = line.name + " · " + line.quantity + line.unit + " · 공급가 " +
        line.supplyAmount.toLocaleString("ko-KR") + "원";
      document.querySelector("#items").append(li);
    }
    document.querySelector("#terms").textContent = [
      terms.description,
      terms.startOn && ("시작 " + terms.startOn),
      terms.endOn && ("종료 " + terms.endOn),
      terms.visitCycle && ("방문 " + terms.visitCycle),
      v.serviceKind === "monthly" && (terms.autoRenew
        ? "자동 갱신 " + terms.renewMonths + "개월 · 해지 통보 " + terms.noticeDays + "일 전"
        : "자동 갱신 없음"),
    ].filter(Boolean).join("\n");
    document.querySelector("#privacy").textContent = v.privacyText;
    document.querySelector("#consent").textContent = v.consentText;
    const strokes = [];
    let pointer = null;
    function paint() {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width) return;
      const scale = Math.min(devicePixelRatio || 1, 2, 1024 / rect.width, 512 / rect.height);
      canvas.width = Math.round(rect.width * scale);
      canvas.height = Math.round(rect.height * scale);
      ctx.strokeStyle = "#162d24";
      ctx.lineWidth = 2.4 * scale;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (const stroke of strokes) {
        ctx.beginPath();
        stroke.forEach(([x, y], k) => ctx[k ? "lineTo" : "moveTo"](x * canvas.width, y * canvas.height));
        ctx.stroke();
      }
    }
    function point(e) {
      const b = canvas.getBoundingClientRect();
      return [(e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height];
    }
    canvas.onpointerdown = (e) => {
      if (pointer !== null || strokes.length >= 2000) return;
      pointer = e.pointerId;
      canvas.setPointerCapture(pointer);
      strokes.push([point(e)]);
    };
    canvas.onpointermove = (e) => {
      if (e.pointerId === pointer) {
        strokes.at(-1).push(point(e));
        paint();
      }
    };
    canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = (e) => {
      if (pointer === e.pointerId) pointer = null;
    };
    const resize = new ResizeObserver(paint);
    resize.observe(canvas);
    document.querySelector("#clear").onclick = () => {
      strokes.length = 0;
      paint();
    };
    form.onchange = () => {
      const typed = el.method.value === "typed";
      document.querySelector("#typing").hidden = !typed;
      document.querySelector("#drawing").hidden = typed;
      el.typed.required = typed;
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      void run(async () => {
        const typed = el.method.value === "typed";
        if (!typed && !strokes.some((s) => s.length > 1)) {
          throw Error("서명을 그리거나 이름 입력을 선택해 주세요.");
        }
        const result = await post("submit", {
          name: el.name.value,
          capacity: el.capacity.value,
          consent: el.consent.checked,
          hash: v.hash,
          consentVersion: v.consentVersion,
          privacyVersion: v.privacyVersion,
          signature: typed
            ? { method: "typed", text: el.typed.value }
            : { method: "draw", png: canvas.toDataURL("image/png").split(",")[1], strokes: strokes.length },
        });
        resize.disconnect();
        document.querySelector("h1").textContent = "서명이 완료되었습니다";
        content.innerHTML = '<p id="pdf"></p><p id="hash"></p>';
        clearPdf();
        void showPdf("completed");
        // 송달 원장은 제출 때 커밋됐다. 화면을 닫아 후속 요청이 끊겨도 크론이 미처리 건을 이어받는다.
        void fetch(api("delivery"), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Sign-CSRF": csrf },
          body: "{}",
          credentials: "same-origin",
          referrerPolicy: "no-referrer",
        }).catch(() => {});
        document.querySelector("#hash").textContent = "완료본 SHA-256 " + result.hash;
        notice.textContent = "완료본은 이 화면에서 10분 동안 받을 수 있습니다.";
      });
    };
    document.querySelector("#decline").onclick = () =>
      run(async () => {
        if (!document.querySelector("#confirmDecline").checked) throw Error("거절 확인을 선택해 주세요.");
        await post("decline", { reason: document.querySelector("#reason").value, confirmed: true });
        resize.disconnect();
        clearPdf();
        content.replaceChildren();
        notice.textContent = "서명 거절을 기록했습니다.";
      });
  });

document.querySelector("#open").disabled = false;
