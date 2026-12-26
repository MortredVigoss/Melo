import { normalizeLocale } from '../../shared/agent/locale.js';
import { runtimeMessage, RUNTIME_MESSAGES } from '../../shared/agent/runtimeMessages.js';
import { currentRequestContext } from '../runtime/requestScope.js';

// Authored replies/errors only. Never pass user names or model prose as keys.
export const SERVER_TEXT = {
  "confirmOperationNotApplied": {
    "zh": "请先核对操作没有产生效果。",
    "en": "First confirm that the operation had no effect.",
    "ja": "先に操作が反映されていないことを確認してください。",
    "ko": "먼저 작업이 적용되지 않았는지 확인하세요.",
    "es": "Confirma primero que la operación no surtió efecto."
  },
  "agentMigration": {
    "zh": "请先在桌面完成 Agent「{name}」的能力迁移，再启动协作。",
    "en": "Complete the capability migration for Agent “{name}” on the desktop before starting collaboration.",
    "ja": "連携を開始する前にデスクトップで Agent「{name}」の権限移行を完了してください。",
    "ko": "협업 전에 데스크톱에서 Agent ‘{name}’의 기능 이전을 완료해 주세요.",
    "es": "Completa la migración de capacidades del Agent «{name}» en el escritorio antes de colaborar."
  },
  "delegationDenied": {
    "zh": "目标 Agent 未授权、已在调用链中或超过委派深度。",
    "en": "The target Agent is unauthorized, already in the call chain, or beyond the delegation depth limit.",
    "ja": "対象 Agent は未許可、呼び出し中、または委任の深さ上限を超えています。",
    "ko": "대상 Agent가 허용되지 않았거나 호출 중이거나 위임 깊이 제한을 초과했습니다.",
    "es": "El Agent no está autorizado, ya está en la cadena o supera el límite de delegación."
  },
  "noActiveReply": {
    "zh": "这个对话当前没有进行中的回复。",
    "en": "This conversation has no reply in progress.",
    "ja": "この会話には処理中の回答がありません。",
    "ko": "이 대화에는 진행 중인 답변이 없습니다.",
    "es": "Esta conversación no tiene una respuesta en curso."
  },
  "videoMissing": {
    "zh": "视频不存在。",
    "en": "Video not found.",
    "ja": "動画が見つかりません。",
    "ko": "동영상을 찾을 수 없습니다.",
    "es": "No se encontró el vídeo."
  },
  "attachmentMissing": {
    "zh": "附件不存在。",
    "en": "Attachment not found.",
    "ja": "添付ファイルが見つかりません。",
    "ko": "첨부 파일을 찾을 수 없습니다.",
    "es": "No se encontró el archivo adjunto."
  },
  "localCapabilityOnly": {
    "zh": "能力放宽只能在本机桌面设置中确认。",
    "en": "Capability expansion must be confirmed in local desktop settings.",
    "ja": "権限の拡張はローカルのデスクトップ設定で確認してください。",
    "ko": "기능 확대는 로컬 데스크톱 설정에서 확인해야 합니다.",
    "es": "La ampliación de capacidades debe confirmarse en los ajustes locales del escritorio."
  },
  "syncLimit": {
    "zh": "同步资料超过 8 MiB 容量，原记录已保留。请先导出备份并减少同步资料。",
    "en": "Sync data exceeds 8 MiB. Existing records were preserved. Export a backup and reduce the synced data.",
    "ja": "同期データが 8 MiB を超えています。既存の記録は保持されています。バックアップを出力して同期内容を減らしてください。",
    "ko": "동기화 데이터가 8 MiB를 초과했습니다. 기존 기록은 보존되었습니다. 백업한 후 동기화 데이터를 줄여 주세요.",
    "es": "Los datos superan 8 MiB. Se conservaron los registros. Exporta una copia y reduce los datos sincronizados."
  },
  "embeddingOffline": {
    "zh": "嵌入服务未响应；当前使用关键词检索。",
    "en": "The embedding service is unavailable; keyword search is in use.",
    "ja": "埋め込みサービスが応答しないためキーワード検索を使用しています。",
    "ko": "임베딩 서비스가 응답하지 않아 키워드 검색을 사용합니다.",
    "es": "El servicio de embeddings no responde; se usa búsqueda por palabras clave."
  },
  "embeddingDimensions": {
    "zh": "模型报告 {actual} 维，索引需要 {expected} 维。",
    "en": "The model reports {actual} dimensions; the index requires {expected}.",
    "ja": "モデルは {actual} 次元、索引には {expected} 次元が必要です。",
    "ko": "모델은 {actual}차원이며 인덱스에는 {expected}차원이 필요합니다.",
    "es": "El modelo indica {actual} dimensiones; el índice necesita {expected}."
  },
  "embeddingChanged": {
    "zh": "嵌入模型已变化，需要安全重建索引。",
    "en": "The embedding model changed; the index needs a safe rebuild.",
    "ja": "埋め込みモデルが変更されたため索引の安全な再構築が必要です。",
    "ko": "임베딩 모델이 변경되어 인덱스를 안전하게 다시 만들어야 합니다.",
    "es": "El modelo de embeddings cambió; hay que reconstruir el índice de forma segura."
  },
  "embeddingMissing": {
    "zh": "部分记忆尚未建立语义索引。",
    "en": "Some memories are not yet semantically indexed.",
    "ja": "一部の記憶はまだ意味索引に登録されていません。",
    "ko": "일부 기억에 의미 인덱스가 아직 없습니다.",
    "es": "Algunos recuerdos aún no tienen índice semántico."
  },
  "runPartial": {
    "zh": "部分完成",
    "en": "Partially completed",
    "ja": "一部完了",
    "ko": "부분 완료",
    "es": "Completada en parte"
  },
  "runPartialNotification": {
    "zh": "任务只完成了一部分，点开查看结果。",
    "en": "A task is only partly complete. Open to see the result.",
    "ja": "タスクは一部のみ完了しました。開いて結果を確認できます。",
    "ko": "작업이 일부만 완료되었습니다. 열어서 결과를 확인하세요.",
    "es": "Solo se ha completado parte de la tarea. Ábrela para ver el resultado."
  },
  "runDone": {
    "zh": "已完成",
    "en": "Finished",
    "ja": "完了しました",
    "ko": "완료했습니다",
    "es": "Terminado"
  },
  "runNeedsYou": {
    "zh": "在等你确认",
    "en": "Waiting for your answer",
    "ja": "確認を待っています",
    "ko": "확인을 기다리고 있습니다",
    "es": "Espera tu respuesta"
  },
  "runProblem": {
    "zh": "没有完成",
    "en": "Did not finish",
    "ja": "完了しませんでした",
    "ko": "완료하지 못했습니다",
    "es": "No terminó"
  },
  "reminderDue": {
    "zh": "到提醒时间了",
    "en": "It is time",
    "ja": "リマインダーの時間です",
    "ko": "알림 시간입니다",
    "es": "Es la hora"
  },
  "reminderDueNotification": {
    "zh": "有一条提醒到时间了，点开查看。",
    "en": "A reminder is due. Open to see it.",
    "ja": "リマインダーの時間です。開いて確認できます。",
    "ko": "알림 시간이 되었습니다. 열어서 확인하세요.",
    "es": "Tienes un recordatorio. Abre para verlo."
  },
  "runDoneNotification": {
    "zh": "任务已完成，点开查看结果。",
    "en": "A task has finished. Open to see the result.",
    "ja": "タスクが完了しました。開いて結果を確認できます。",
    "ko": "작업을 완료했습니다. 열어서 결과를 확인하세요.",
    "es": "Una tarea ha terminado. Abre para ver el resultado."
  },
  "runNeedsYouNotification": {
    "zh": "任务在等你确认，点开处理。",
    "en": "A task is waiting for your answer. Open to reply.",
    "ja": "タスクが確認を待っています。開いて回答してください。",
    "ko": "작업이 확인을 기다리고 있습니다. 열어서 답해 주세요.",
    "es": "Una tarea espera tu respuesta. Abre para responder."
  },
  "runProblemNotification": {
    "zh": "任务没有完成，点开查看原因。",
    "en": "A task did not finish. Open to see why.",
    "ja": "タスクは完了しませんでした。開いて原因を確認できます。",
    "ko": "작업을 완료하지 못했습니다. 열어서 원인을 확인하세요.",
    "es": "Una tarea no terminó. Abre para ver por qué."
  },
  "mcpSignInDone": {
    "zh": "登录完成。可以关闭这个页面，回到 Melo。",
    "en": "You are signed in. You can close this page and return to Melo.",
    "ja": "ログインしました。このページを閉じて Melo に戻ってください。",
    "ko": "로그인했습니다. 이 페이지를 닫고 Melo로 돌아가세요.",
    "es": "Has iniciado sesión. Puedes cerrar esta página y volver a Melo."
  },
  "mcpSignInFailed": {
    "zh": "没有登录成功。请回到 Melo 查看原因，再试一次。",
    "en": "The sign-in did not work. Return to Melo to see why, then try again.",
    "ja": "ログインできませんでした。Melo に戻って理由を確認し、もう一度お試しください。",
    "ko": "로그인하지 못했습니다. Melo로 돌아가 이유를 확인하고 다시 시도해 주세요.",
    "es": "No se pudo iniciar sesión. Vuelve a Melo para ver el motivo e inténtalo de nuevo."
  },
  "mcpSignInUnknown": {
    "zh": "这个页面不属于正在进行的登录。请回到 Melo 重新开始。",
    "en": "This page does not belong to a sign-in in progress. Return to Melo and start again.",
    "ja": "このページは進行中のログインのものではありません。Melo に戻ってやり直してください。",
    "ko": "이 페이지는 진행 중인 로그인의 것이 아닙니다. Melo로 돌아가 다시 시작해 주세요.",
    "es": "Esta página no pertenece a un inicio de sesión en curso. Vuelve a Melo y empieza de nuevo."
  },
  "oauthNotSaved": {
    "zh": "授权未保存，连接可能已变更或授权服务不可用。请返回 Melo 重试。",
    "en": "Authorization was not saved. The connection may have changed or the authorization service may be unavailable. Return to Melo and retry.",
    "ja": "認証を保存できませんでした。接続が変更されたか認証サービスを利用できない可能性があります。Melo で再試行してください。",
    "ko": "인증을 저장하지 못했습니다. 연결이 변경되었거나 인증 서비스를 사용할 수 없습니다. Melo에서 다시 시도해 주세요.",
    "es": "No se guardó la autorización. La conexión puede haber cambiado o el servicio no estar disponible. Vuelve a Melo e inténtalo otra vez."
  }
};
export function serverText(id, params = {}, locale) {
  const context = currentRequestContext();
  const language = normalizeLocale(locale || context?.replyLocale || context?.config?.replyLanguage || context?.interfaceLanguage);
  if (RUNTIME_MESSAGES[id]) return runtimeMessage(id, language, params);
  const row = SERVER_TEXT[id];
  return (row?.[language] || row?.en || id).replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(params, key) ? String(params[key]) : match);
}
