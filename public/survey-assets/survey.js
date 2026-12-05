"use strict";
const openButton = document.querySelector("#open"),
  form = document.querySelector("form"),
  notice = document.querySelector("#notice");
let csrf, token;
for (let i = 1; i <= 5; i++) {
  const label = document.createElement("label"), radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "score";
  radio.required = true;
  radio.value = String(i);
  label.append(radio, i + "점" + (i === 1 ? " 매우 불만족" : i === 5 ? " 매우 만족" : ""));
  form.querySelector("fieldset").append(label);
}
async function post(action, data) {
  const response = await fetch("/api/erp/survey/" + action, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(csrf && { "X-Survey-CSRF": csrf }) },
    body: JSON.stringify(data),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw Error(
      response.status === 429 ? "잠시 후 다시 시도해 주세요." : err.message || "설문을 열 수 없습니다.",
    );
  }
  return response.json();
}
function done() {
  openButton.hidden = true;
  form.hidden = true;
  notice.textContent = "응답을 받았습니다. 감사합니다.";
}
openButton.onclick = async () => {
  token ??= location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  openButton.disabled = true;
  try {
    const result = await post("open", { token });
    token = null;
    if (result.done) return done();
    csrf = result.csrf;
    openButton.hidden = true;
    form.hidden = false;
    notice.textContent = "";
    form.querySelector("input").focus();
  } catch (e) {
    notice.textContent = e.message;
  } finally {
    openButton.disabled = false;
  }
};
form.onsubmit = async (e) => {
  e.preventDefault();
  const data = new FormData(form), button = form.querySelector("button");
  button.disabled = true;
  try {
    await post("submit", { score: Number(data.get("score")), comment: data.get("comment") });
    done();
  } catch (e) {
    notice.textContent = e.message;
  } finally {
    button.disabled = false;
  }
};

openButton.disabled = false;
