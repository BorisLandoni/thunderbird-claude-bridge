"use strict";
/* global ExtensionCommon, ChromeUtils, Services, Ci, Components */
// Le WebExtension non hanno un comando "scarica posta": si usa quello interno di Thunderbird.
var { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
var { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");

function fetchServer(server, msgWindow) {
  return new Promise((resolve) => {
    const listener = {
      QueryInterface: ChromeUtils.generateQI(["nsIUrlListener"]),
      OnStartRunningUrl() {},
      OnStopRunningUrl(url, status) {
        resolve(Components.isSuccessCode(status) ? "ok" : "errore 0x" + (status >>> 0).toString(16));
      },
    };
    try {
      // per i POP3 con posta in arrivo globale rootMsgFolder e' quello dell'account di destinazione
      const root = server.type == "pop3" ? server.rootMsgFolder : server.rootFolder;
      const inbox = root.getFolderWithFlags(Ci.nsMsgFolderFlags.Inbox) || server.rootFolder;
      if (server.type == "pop3") MailServices.pop3.GetNewMail(msgWindow, listener, inbox, server);
      else server.getNewMessages(inbox, msgWindow, listener);
      if (server.type == "imap") {
        // anche la cartella dello spam, che la pulizia controlla
        const junk = server.rootFolder.getFolderWithFlags(Ci.nsMsgFolderFlags.Junk);
        if (junk) junk.updateFolder(msgWindow);
      }
    } catch (e) {
      resolve("errore: " + ((e && e.message) || e));
    }
  });
}

var bridgeMail = class extends ExtensionCommon.ExtensionAPI {
  getAPI() {
    return {
      bridgeMail: {
        async getNewMail(waitSeconds) {
          const win = Services.wm.getMostRecentWindow("mail:3pane");
          const msgWindow = (win && win.msgWindow) || null;
          const report = [];
          const jobs = [];
          for (const server of MailServices.accounts.allServers) {
            if (!["pop3", "imap"].includes(server.type)) continue;
            const row = { account: server.prettyName, type: server.type, status: "ancora in corso" };
            report.push(row);
            // niente finestre di richiesta password
            if (server.passwordPromptRequired) { row.status = "saltato: password non memorizzata"; continue; }
            jobs.push(fetchServer(server, msgWindow).then((s) => { row.status = s; }));
          }
          await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, waitSeconds * 1000))]);
          return { accounts: report, pending: report.filter((r) => r.status == "ancora in corso").length };
        },
      },
    };
  }
};
