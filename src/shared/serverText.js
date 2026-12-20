import { normalizeLocale } from '../../shared/agent/locale.js';
import { runtimeMessage, RUNTIME_MESSAGES } from '../../shared/agent/runtimeMessages.js';
import { currentRequestContext } from '../runtime/requestScope.js';

// Authored replies/errors only. Never pass user names or model prose as keys.
export const SERVER_TEXT = {
  "restoreChanged": {
    "zh": "恢复记录、文件或备份内容已修改，未写入。请重新核对。",
    "en": "The recovery record, file or backup changed. Nothing was written. Check the files again.",
    "ja": "復元記録、ファイルまたはバックアップが変更されました。書き込んでいません。再確認してください。",
    "ko": "복원 기록, 파일 또는 백업이 변경되었습니다. 기록하지 않았습니다. 다시 확인하세요.",
    "es": "El registro de recuperación, el archivo o la copia han cambiado. No se escribió nada. Vuelve a comprobarlos."
  },
  "restoreUnknown": {
    "zh": "文件发布结果待核对，勿重复写入。请只读检查以下文件。",
    "en": "The write outcome is unknown. Do not write again. Inspect the following files in read-only mode.",
    "ja": "書き込み結果が不明です。再度書き込まず、次のファイルを読み取り専用で確認してください。",
    "ko": "파일 기록 결과를 알 수 없습니다. 다시 쓰지 말고 다음 파일을 읽기 전용으로 확인하세요.",
    "es": "Se desconoce el resultado de la escritura. No vuelvas a escribir. Revisa estos archivos en modo de solo lectura."
  },
  "restoreRecordMissing": {
    "zh": "恢复记录不完整。",
    "en": "The recovery record is incomplete.",
    "ja": "復元記録が不完全です。",
    "ko": "복원 기록이 불완전합니다.",
    "es": "El registro de recuperación está incompleto."
  },
  "connectorReceiptUnstored": {
    "zh": "连接器已返回成功，本地回执保存失败。请核对外部服务记录，勿重复执行。",
    "en": "The connector reported success, but the receipt could not be saved. Check the service records. Do not repeat the action.",
    "ja": "コネクタは成功を返しましたが、記録を保存できませんでした。サービスの履歴を確認し、再実行しないでください。",
    "ko": "커넥터가 성공을 반환했지만 결과를 저장하지 못했습니다. 서비스 기록을 확인하세요. 다시 실행하지 마세요.",
    "es": "El conector indicó que la acción se completó, pero no se pudo guardar el comprobante. Consulta el registro del servicio. No repitas la acción."
  },
  "connectorRetired": {
    "zh": "连接器、权限或请求内容已变化，当前审批未执行。请重新发起审批。",
    "en": "The connector, authorization or request changed. No action was taken. Request a new approval.",
    "ja": "コネクタの認証が失効したため、保留中の操作は実行されませんでした。",
    "ko": "커넥터 인증이 만료되어 대기 중인 작업이 실행되지 않았습니다.",
    "es": "La autorización del conector caducó. No se ejecutó la acción pendiente."
  },
  "approvalOutcomeUnknown": {
    "zh": "操作已启动，结果或记录尚未确认。请先核对文件或命令结果，勿重复执行。",
    "en": "The action started but its result or receipt is unconfirmed. Check the file or command output before doing anything else.",
    "ja": "操作は開始されましたが、結果または記録を確認できませんでした。再実行せず、まずファイルやコマンドの結果を確認してください。",
    "ko": "작업이 시작되었지만 결과나 기록을 확인하지 못했습니다. 다시 실행하지 말고 파일이나 명령 결과를 확인하세요.",
    "es": "La acción se inició, pero no se pudo confirmar el resultado o el registro. Comprueba el archivo o la salida del comando antes de repetirla."
  },
  "approvalNotPermitted": {
    "zh": "当前请求已限制此操作，未创建审批。",
    "en": "This turn no longer permits the action. No approval was created.",
    "ja": "現在のリクエストではこの操作は許可されていないため、承認を作成しませんでした。",
    "ko": "현재 요청에서 이 작업을 허용하지 않아 승인을 생성하지 않았습니다.",
    "es": "La solicitud actual ya no permite esta acción. No se creó ninguna aprobación."
  },
  "connectorUnknown": {
    "zh": "连接器请求的结果尚未确认。请核对外部服务记录，不会自动重发。",
    "en": "The connector outcome is unknown. Check the service records. Melo will not resend the request.",
    "ja": "コネクタの処理結果が不明です。サービスの履歴を確認してください。自動で再送されることはありません。",
    "ko": "커넥터 요청 결과를 확인할 수 없습니다. 서비스 기록을 확인하세요. 자동으로 다시 보내지 않습니다.",
    "es": "No se pudo confirmar el resultado del conector. Consulta el historial del servicio. Melo no volverá a enviar la solicitud."
  },
  "connectorFailed": {
    "zh": "连接器报告操作失败。请核对服务记录。",
    "en": "The connector reported a failure. Check the service records.",
    "ja": "コネクタが失敗を報告しました。サービスの履歴を確認してください。",
    "ko": "커넥터에서 오류를 보고했습니다. 서비스 기록을 확인하세요.",
    "es": "El conector informó de un fallo. Consulta el historial del servicio."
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
  "oauthNotSaved": {
    "zh": "授权未保存，连接可能已变更或授权服务不可用。请返回 Melo 重试。",
    "en": "Authorization was not saved. The connection may have changed or the authorization service may be unavailable. Return to Melo and retry.",
    "ja": "認証を保存できませんでした。接続が変更されたか認証サービスを利用できない可能性があります。Melo で再試行してください。",
    "ko": "인증을 저장하지 못했습니다. 연결이 변경되었거나 인증 서비스를 사용할 수 없습니다. Melo에서 다시 시도해 주세요.",
    "es": "No se guardó la autorización. La conexión puede haber cambiado o el servicio no estar disponible. Vuelve a Melo e inténtalo otra vez."
  }
};
export function serverText(id, params = {}, locale, fallback = 'en') {
  const context = currentRequestContext();
  const language = normalizeLocale(locale || context?.replyLocale || context?.config?.replyLanguage || context?.interfaceLanguage, fallback);
  if (RUNTIME_MESSAGES[id]) return runtimeMessage(id, language, params);
  const row = SERVER_TEXT[id];
  return (row?.[language] || row?.en || id).replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(params, key) ? String(params[key]) : match);
}
