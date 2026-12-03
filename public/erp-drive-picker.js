/* The picker lives only as long as its ERP dialog. */
window.addEventListener("message", function start(event) {
  if (
    window.parent === window || event.source !== window.parent || event.origin !== location.origin ||
    event.data?.type !== "open-erp-picker" || !event.ports[0]
  ) return;
  window.removeEventListener("message", start);
  const port = event.ports[0], { accessToken, key, appId, folder } = event.data;
  const fail = () => port.postMessage({ error: true });
  const script = document.createElement("script");
  script.src = "https://apis.google.com/js/api.js";
  script.onerror = fail;
  script.onload = () =>
    gapi.load("picker", {
      timeout: 12000,
      ontimeout: fail,
      onerror: fail,
      callback: () => {
        try {
          const api = google.picker;
          const views = [new api.DocsView(), new api.DocsView().setEnableDrives(true)];
          const builder = new api.PickerBuilder();
          for (const view of views) {
            if (folder) {
              view.setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(
                "application/vnd.google-apps.folder",
              );
            }
            builder.addView(view);
          }
          const picker = builder.setOAuthToken(accessToken).setDeveloperKey(key)
            .setAppId(appId).setOrigin(location.origin).setLocale("ko").setTitle(
              folder ? "저장 폴더 선택" : "붙일 파일 선택",
            )
            .setSize(Math.max(280, innerWidth - 8), Math.max(240, innerHeight - 8))
            .setCallback((result) => {
              if (result.action === api.Action.PICKED) port.postMessage({ id: result.docs[0]?.id });
              if (result.action === api.Action.CANCEL) port.postMessage({ cancel: true });
            }).build();
          document.querySelector("p").hidden = true;
          picker.setVisible(true);
          port.postMessage({ ready: true });
        } catch {
          fail();
        }
      },
    });
  document.head.append(script);
});
