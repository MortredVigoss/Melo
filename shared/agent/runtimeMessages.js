import { normalizeLocale } from './locale.js';
export const RUNTIME_MESSAGES = {
  "actionPartial": {"zh":"只确认了部分操作，请核对其余结果。","en":"Only some actions were confirmed. Check the remaining results.","ja":"一部の操作だけ確認できました。残りの結果をご確認ください。","ko":"일부 작업만 확인했습니다. 나머지 결과를 확인하세요.","es":"Solo se confirmaron algunas acciones. Revisa los demás resultados."},
  "actionUncertain": {"zh":"有操作的结果仍不明确，请先核对实际结果，避免重复执行。","en":"An action has an unknown outcome. Check the result before taking further action to avoid duplicating it.","ja":"結果が不明な操作があります。重複を避けるため、先に実際の結果をご確認ください。","ko":"결과를 알 수 없는 작업이 있습니다. 중복 실행을 피하려면 먼저 결과를 확인하세요.","es":"Se desconoce el resultado de una acción. Compruébalo antes de continuar para evitar duplicados."},
  "answerNotReviewed": {"zh": "审核未完成：这条回答涉及较高风险，请先当作参考，采取行动前再向可靠来源或专业人士确认。", "en": "Review not completed: this matter carries higher risk, so treat the answer as a reference and confirm it with a reliable source or a professional before you act.", "ja": "レビュー未完了：リスクの高い内容なので参考にとどめ、行動する前に信頼できる情報源や専門家に確認してください。", "ko": "검토 미완료: 위험도가 높은 내용이므로 참고로만 보고, 행동하기 전에 믿을 수 있는 출처나 전문가에게 확인하세요.", "es": "Revisión no completada: el asunto conlleva más riesgo; toma la respuesta como referencia y confírmala con una fuente fiable o un profesional antes de actuar."},
  "reviewDoubts": {"zh": "复核成员对下面几处有不同意见，请先确认：", "en": "The reviewer disagrees on the following points. Please confirm them first:", "ja": "レビュー担当は次の点に異論があります。先に確認してください：", "ko": "검토자가 다음 부분에 이견이 있습니다. 먼저 확인하세요:", "es": "El revisor discrepa en los siguientes puntos. Confírmalos antes:"},
  "openClaim": {"zh": "没能查实：{claim}", "en": "Not confirmed: {claim}", "ja": "確認できなかった点：{claim}", "ko": "확인하지 못한 점: {claim}", "es": "Sin confirmar: {claim}"},
  "choicesNumbered": {"zh": "回复数字就按它做，后面可以加上你的条件，例如“2 + 你的条件”；也可以直接打字回答。", "en": "Reply with a number to go ahead with it, with your own conditions if you like, as in “2 + your condition”, or answer in your own words.", "ja": "番号を返信するとその内容で進めます。「2 + 条件」のように条件を足すことも、自由に答えることもできます。", "ko": "번호로 답하면 그대로 진행합니다. “2 + 조건”처럼 조건을 덧붙이거나 직접 입력해도 됩니다.", "es": "Responde con un número para seguir con esa opción; puedes añadir condiciones, como «2 + tu condición», o responder con tus palabras."},
  "choicesSpoken": {"zh": "可以选：{options}。也可以直接说你的想法。", "en": "You can choose: {options}. Or tell me in your own words.", "ja": "選択肢は、{options}です。自由に答えても大丈夫です。", "ko": "선택지는 {options}입니다. 자유롭게 말씀하셔도 됩니다.", "es": "Puedes elegir: {options}. O dímelo con tus palabras."},
  "choicesSeparator": {"zh": "；", "en": "; ", "ja": "、", "ko": ", ", "es": "; "},
  "stage.askUser": {"zh": "向你提问", "en": "Asked you a question", "ja": "あなたへの質問", "ko": "질문함", "es": "Pregunta para ti"},
  "actionNotPerformed": {"zh": "执行记录：这次还没有执行你要求的操作。", "en": "Execution record: the action you asked for has not been carried out.", "ja": "実行記録：依頼された操作はまだ実行されていません。", "ko": "실행 기록: 요청하신 작업은 아직 실행되지 않았습니다.", "es": "Registro de ejecución: la acción que pediste aún no se ha realizado."},
  "actionUnsuccessful": {"zh": "执行记录：这次试过的改动或操作都没有执行成功。", "en": "Execution record: the changes or actions tried this time were not carried out.", "ja": "実行記録：今回試みた変更や操作は、いずれも実行されていません。", "ko": "실행 기록: 이번에 시도한 변경이나 작업은 모두 실행되지 않았습니다.", "es": "Registro de ejecución: los cambios o acciones intentados esta vez no se han realizado."},
  "noToolSucceeded": {"zh": "这次用到的工具都没有成功", "en": "None of the tools used this time succeeded", "ja": "今回使ったツールはいずれも成功しませんでした", "ko": "이번에 사용한 도구가 모두 성공하지 못했습니다", "es": "Ninguna de las herramientas usadas tuvo éxito"},
  "actionsRecorded": {"zh": "已完成，操作有执行记录", "en": "Done; the actions are on record", "ja": "完了。操作の実行記録があります", "ko": "완료됨, 작업 실행 기록 있음", "es": "Hecho; las acciones constan en el registro"},
  "reviewPassed": {"zh": "独立复核没有发现问题", "en": "The independent review found no problem", "ja": "独立レビューで問題は見つかりませんでした", "ko": "독립 검토에서 문제가 발견되지 않았습니다", "es": "La revisión independiente no encontró problemas"},
  "reviewMissing": {"zh": "独立复核没有完成", "en": "The independent review was not completed", "ja": "独立レビューは完了していません", "ko": "독립 검토가 완료되지 않았습니다", "es": "La revisión independiente no se completó"},
  "openPoint": {"zh": "有一处没能查实，已在回答里注明", "en": "One point could not be confirmed; the answer says which", "ja": "確認できなかった点があり、回答に明記しています", "ko": "확인하지 못한 점이 있어 답변에 표시했습니다", "es": "Un punto no se pudo confirmar; la respuesta indica cuál"},
  "doubtsNoted": {"zh": "复核有不同意见，已在回答里注明", "en": "The reviewer disagrees on some points; the answer lists them", "ja": "レビューに異論があり、回答に明記しています", "ko": "검토 이견이 있어 답변에 표시했습니다", "es": "El revisor discrepa en algunos puntos; la respuesta los indica"},
  "deliveryNothingWritten": {"zh": "这次没来得及写出回答。执行记录已保留，发送“继续”我接着做。", "en": "There was no time to write an answer. The execution record is kept; send “continue” and I will go on.", "ja": "今回は回答をまとめる前に終了しました。実行記録は残っています。「続けて」と送れば再開します。", "ko": "이번에는 답변을 작성하지 못했습니다. 실행 기록은 남아 있으니 “계속”이라고 보내면 이어서 하겠습니다.", "es": "No hubo tiempo de escribir una respuesta. El registro se conserva; envía «continuar» y sigo."},
  "urgentHelp": {
    "zh": "如果可能有人正处在紧急危险中，请先联系当地的急救、报警或危机求助电话，或请身边的人马上帮忙，不要等这条回答。",
    "en": "If someone may be in immediate danger, contact your local emergency or crisis services, or ask someone nearby for help now. Do not wait for this answer.",
    "ja": "誰かに差し迫った危険があるかもしれない場合は、この回答を待たずに、まず地域の救急・警察・緊急相談窓口に連絡するか、近くの人に助けを求めてください。",
    "ko": "누군가 당장 위험할 수 있다면 이 답변을 기다리지 말고 먼저 지역 응급 구조, 경찰 또는 위기 상담 전화에 연락하거나 주변 사람에게 바로 도움을 요청하세요.",
    "es": "Si alguien puede estar en peligro inmediato, contacta ya con los servicios locales de emergencia o de crisis, o pide ayuda a alguien cercano. No esperes a esta respuesta."
  },
  "stage.urgentHelp": {"zh":"先提示求助","en":"Advice to get help first","ja":"先に助けを求める案内","ko":"먼저 도움 요청 안내","es":"Aviso para pedir ayuda primero"},
  "output.reviewAssigned": {"zh":"独立复核这条高风险回答","en":"Independently review this high-risk answer","ja":"この高リスクの回答を独立してレビュー","ko":"이 고위험 답변을 독립적으로 검토","es":"Revisar de forma independiente esta respuesta de alto riesgo"},
  "output.reviewPassed": {"zh":"独立复核通过","en":"Independent review passed","ja":"独立レビューに合格","ko":"독립 검토 통과","es":"Revisión independiente superada"},
  "output.reviewReturned": {"zh":"独立复核没有通过","en":"Independent review did not pass","ja":"独立レビューで不合格","ko":"독립 검토를 통과하지 못함","es":"Revisión independiente no superada"},
  "output.reviewUnavailable": {"zh":"没能完成独立复核，回答会注明","en":"The independent review could not run; the answer says so","ja":"独立レビューを実行できず、その旨を回答に明記します","ko":"독립 검토를 실행하지 못했으며 답변에 표시합니다","es":"No se pudo hacer la revisión independiente; la respuesta lo indica"},
  'output.searchConversationConnection': {
    zh: '本次改用对话连接检索：岗位连接没有验证过的原生搜索。',
    en: 'Using the conversation connection for search. Native search has not been verified on the member connection.',
    ja: '会話の接続で検索します。メンバーの接続ではネイティブ検索を確認できていません。',
    ko: '대화 연결로 검색합니다. 멤버 연결에서 기본 검색 기능이 확인되지 않았습니다.',
    es: 'Se usa la conexión de la conversación para buscar. La búsqueda nativa de la conexión del miembro no está verificada.'
  },
  "deliveryUnverified": {"zh":"未核验","en":"Unverified","ja":"未検証","ko":"미검증","es":"Sin verificar"},

  "deliveryContinue": {
    "zh": "发送“继续”我接着补。",
    "en": "Send “continue” to resume the remaining work.",
    "ja": "「続けて」と送ると残りを進めます。",
    "ko": "“계속”을 보내면 남은 작업을 이어갑니다.",
    "es": "Envía «continuar» para retomar lo pendiente."
  },
  "deliveryEvidence": {
    "zh": "已执行的工具与结果（由宿主记录）：",
    "en": "Executed tools and results (host records):",
    "ja": "実行したツールと結果（ホスト記録）：",
    "ko": "실행한 도구와 결과(호스트 기록):",
    "es": "Herramientas ejecutadas y resultados (registro del sistema):"
  },
  "deliveryRounds": {
    "zh": "已达轮数上限",
    "en": "Round limit reached",
    "ja": "実行回数の上限",
    "ko": "실행 횟수 한도 도달",
    "es": "Límite de rondas alcanzado"
  },
  "deliveryBudget": {
    "zh": "已达运行预算",
    "en": "Run budget reached",
    "ja": "実行予算の上限",
    "ko": "실행 예산 한도 도달",
    "es": "Presupuesto de ejecución agotado"
  }
,
  "stop": {
    "zh": "本轮已停止（{reason}）。已有操作和回执已保留，尚未确认任务完成；请调整目标或补充信息后继续。",
    "en": "This turn stopped ({reason}). Existing actions and receipts are preserved; task completion is unverified. Please adjust the request or supply more information.",
    "ja": "このターンは停止しました（{reason}）。操作と記録は保存されています。完了は未確認です。依頼を調整するか情報を追加してください。",
    "ko": "이번 실행이 중지되었습니다({reason}). 작업과 기록은 보존되었으며 완료 여부는 확인되지 않았습니다. 요청을 조정하거나 정보를 추가해 주세요.",
    "es": "Este turno se detuvo ({reason}). Las acciones y los registros se conservan; la finalización no está verificada. Ajusta la solicitud o añade información."
  },
  "empty": {
    "zh": "未能生成回复，请重试。",
    "en": "I wasn't able to generate a response for this message. Please try again.",
    "ja": "回答を生成できませんでした。もう一度お試しください。",
    "ko": "답변을 생성하지 못했습니다. 다시 시도해 주세요.",
    "es": "No se pudo generar una respuesta. Inténtalo de nuevo."
  },
  "imagePlanChanged": {
    "zh": "图片处理要求已变更，原计划已暂停。请确认新的处理范围后再继续。",
    "en": "The image request changed. The original plan is paused. Confirm the new scope to continue.",
    "ja": "画像処理のご要望が変わったため、元の処理を一時停止しました。新しい対象をご確認ください。",
    "ko": "이미지 요청이 변경되어 기존 작업을 일시 중지했습니다. 새 작업 범위를 확인해 주세요.",
    "es": "La solicitud de imágenes ha cambiado. El plan anterior está en pausa. Confirma el nuevo alcance para continuar."
  },
  "imagePermissionRevoked": {
    "zh": "已按你的最新要求停止后续图片请求。",
    "en": "Further image requests have stopped as requested.",
    "ja": "ご要望に従い、以降の画像リクエストを停止しました。",
    "ko": "요청에 따라 추가 이미지 요청을 중지했습니다.",
    "es": "Se han detenido las solicitudes de imágenes restantes como pediste."
  },
  "networkUnconfirmed": {
    "zh": "没能确认这条消息是否允许联网，所以没有发出图片请求。需要的话请再发送一次。",
    "en": "I could not confirm that this message may go online, so no image request was sent. Send it again if you want to continue.",
    "ja": "このメッセージでオンライン接続が許可されているか確認できなかったため、画像リクエストは送信していません。続ける場合はもう一度送信してください。",
    "ko": "이 메시지에서 온라인 연결이 허용되는지 확인하지 못해 이미지 요청을 보내지 않았습니다. 계속하려면 다시 보내 주세요.",
    "es": "No pude confirmar que este mensaje permita conectarse a internet, así que no envié ninguna solicitud de imagen. Envíalo de nuevo si quieres continuar."
  },
  "mediaUnconfirmed": {
    "zh": "没能确认这条消息是否要生成图片，所以没有发出图片请求。需要的话请再发送一次。",
    "en": "I could not confirm that this message asks for a picture, so no image request was sent. Send it again if you want one.",
    "ja": "このメッセージが画像の作成を求めているか確認できなかったため、画像リクエストは送信していません。必要な場合はもう一度送信してください。",
    "ko": "이 메시지가 이미지 생성을 요청하는지 확인하지 못해 이미지 요청을 보내지 않았습니다. 필요하면 다시 보내 주세요.",
    "es": "No pude confirmar que este mensaje pida una imagen, así que no envié ninguna solicitud de imagen. Envíalo de nuevo si la quieres."
  },
  "mediaDenied": {
    "zh": "此 Agent 未开启生成媒体能力。请在 Agent 设置中开启后重试。",
    "en": "Media generation is disabled for this Agent. Enable it in Agent settings and retry.",
    "ja": "この Agent はメディア生成を許可されていません。設定を確認してください。",
    "ko": "이 Agent의 미디어 생성이 꺼져 있습니다. Agent 설정에서 켜 주세요.",
    "es": "La generación multimedia está desactivada para este Agent. Actívala en sus ajustes."
  },
  "budget": {
    "zh": "本轮运行预算已用完（{reason}）。已有结果已保留，尚未完成的部分请继续处理。",
    "en": "This turn reached its runtime budget ({reason}). Existing results are preserved; remaining work is incomplete.",
    "ja": "実行予算に達しました（{reason}）。結果は保存され、残りの作業は未完了です。",
    "ko": "실행 예산에 도달했습니다({reason}). 기존 결과는 보존되며 남은 작업은 미완료입니다.",
    "es": "Se alcanzó el presupuesto de ejecución ({reason}). Los resultados se conservan; queda trabajo pendiente."
  },
  "completed": {
    "zh": "已完成",
    "en": "Completed",
    "ja": "完了",
    "ko": "완료",
    "es": "Completado"
  },
  "partial": {
    "zh": "部分完成",
    "en": "Partially completed",
    "ja": "一部完了",
    "ko": "부분 완료",
    "es": "Parcialmente completado"
  },
  "blocked": {
    "zh": "受阻",
    "en": "Blocked",
    "ja": "進行不可",
    "ko": "진행 불가",
    "es": "Bloqueado"
  },
  "needs_user": {
    "zh": "等待补充",
    "en": "Needs your input",
    "ja": "入力待ち",
    "ko": "입력 대기",
    "es": "Necesita tu respuesta"
  },
  "cancelled": {
    "zh": "已取消",
    "en": "Cancelled",
    "ja": "キャンセル済み",
    "ko": "취소됨",
    "es": "Cancelado"
  },
  "budget_exhausted": {
    "zh": "预算已用完",
    "en": "Budget exhausted",
    "ja": "予算を使い切りました",
    "ko": "예산 소진",
    "es": "Presupuesto agotado"
  },
  "delivered": {
    "zh": "回答已交付",
    "en": "Answer delivered",
    "ja": "回答を提供しました",
    "ko": "답변 전달됨",
    "es": "Respuesta entregada"
  },
  "unsourced": {
    "zh": "已回答；未检索来源",
    "en": "Answered without retrieving sources",
    "ja": "回答済み・情報源未検索",
    "ko": "답변 완료 · 출처 검색 안 함",
    "es": "Respuesta sin consultar fuentes"
  },
  "supported": {"zh": "已在设备上核对完成状态", "en": "The finished state was checked on the device", "ja": "端末上で完了状態を確認済み", "ko": "기기에서 완료 상태를 확인했습니다", "es": "El estado final se comprobó en el dispositivo"},
  "sourcesRead": {"zh": "已读取相关来源", "en": "Relevant sources read", "ja": "関連する情報源を読みました", "ko": "관련 출처를 읽었습니다", "es": "Fuentes relevantes consultadas"},
  "verified": {
    "zh": "已核对目标状态",
    "en": "Target state verified",
    "ja": "目標の状態を確認済み",
    "ko": "목표 상태 확인됨",
    "es": "Estado del objetivo verificado"
  },
  "unverified": {
    "zh": "尚无目标完成证据",
    "en": "Goal completion is unverified",
    "ja": "目標達成は未確認です",
    "ko": "목표 완료 미확인",
    "es": "Finalización del objetivo no verificada"
  },
  "unknown": {
    "zh": "完成状态未知",
    "en": "Completion unknown",
    "ja": "完了状態不明",
    "ko": "완료 상태 알 수 없음",
    "es": "Finalización desconocida"
  },
  "teamDone": {
    "zh": "已汇总成员交付；详见各成员回执",
    "en": "Member deliveries summarized; see individual receipts",
    "ja": "メンバーの成果を集約済み・各記録をご確認ください",
    "ko": "멤버 결과 요약 완료 · 개별 기록 참조",
    "es": "Entregas resumidas; consulta los registros de cada miembro"
  },
  "teamPartial": {
    "zh": "团队尚未全部完成；详见各成员回执",
    "en": "Team delivery is incomplete; see member receipts",
    "ja": "チームの作業は未完了です・各記録をご確認ください",
    "ko": "팀 작업 미완료 · 멤버 기록 참조",
    "es": "Entrega del equipo incompleta; consulta los registros"
  },
  "stage.compact": {
    "zh": "压缩早期对话",
    "en": "Condensing earlier conversation",
    "ja": "以前の会話を圧縮",
    "ko": "이전 대화 압축",
    "es": "Condensando la conversación anterior"
  },
  "stage.condense": {
    "zh": "工具结果已压缩",
    "en": "Tool results condensed",
    "ja": "ツール結果を圧縮済み",
    "ko": "도구 결과 압축됨",
    "es": "Resultados de herramientas condensados"
  },
  "stage.budget": {
    "zh": "运行预算已用完",
    "en": "Runtime budget exhausted",
    "ja": "実行予算を使い切りました",
    "ko": "실행 예산 소진",
    "es": "Presupuesto de ejecución agotado"
  },
  "stage.stopped": {
    "zh": "执行已停止",
    "en": "Execution stopped",
    "ja": "実行停止",
    "ko": "실행 중지",
    "es": "Ejecución detenida"
  },
  "stage.format": {
    "zh": "整理回答与引用",
    "en": "Formatting reply and citations",
    "ja": "回答と引用を整理",
    "ko": "답변과 인용 정리",
    "es": "Organizando respuesta y citas"
  },
  "stage.dispatch": {"zh":"分发任务","en":"Assigning task","ja":"タスクの割り当て","ko":"작업 배정","es":"Asignando tarea"},
  "stage.redispatch": {"zh":"补派未完成事项","en":"Assigning missing work","ja":"未完了項目の割り当て","ko":"남은 작업 배정","es":"Asignando trabajo pendiente"},
  "stage.textMember": {"zh":"文字成员作答","en":"Text member answering","ja":"文章担当が回答","ko":"텍스트 담당 응답","es":"Respuesta del miembro de texto"},
  "stage.delivery": {
    "zh": "核对任务交付",
    "en": "Checking task delivery",
    "ja": "タスクの完了を確認",
    "ko": "작업 완료 확인",
    "es": "Verificando la entrega"
  },
  "stage.vision": {
    "zh": "图片输入准备",
    "en": "Preparing image input",
    "ja": "画像入力を準備",
    "ko": "이미지 입력 준비",
    "es": "Preparando la entrada de imagen"
  },
  "stage.degraded": {
    "zh": "对话摘要降级",
    "en": "Conversation summary fallback",
    "ja": "会話要約を代替方式で作成",
    "ko": "대화 요약 대체 방식 사용",
    "es": "Resumen de conversación alternativo"
  },
  "stage.restored": {
    "zh": "对话摘要已恢复",
    "en": "Conversation summary restored",
    "ja": "会話要約を復元済み",
    "ko": "대화 요약 복구됨",
    "es": "Resumen de conversación restaurado"
  },
  "stage.history": {
    "zh": "早期话题原文",
    "en": "Earlier topic excerpts",
    "ja": "以前のトピックの抜粋",
    "ko": "이전 주제 발췌",
    "es": "Extractos de temas anteriores"
  },
  "stage.repositoryGuidance": {
    "zh": "读取项目规则",
    "en": "Reading repository guidance",
    "ja": "リポジトリの規約を読む",
    "ko": "저장소 규칙 읽기",
    "es": "Leyendo las pautas del repositorio"
  },
  "stage.knowledge": {
    "zh": "知识片段检索",
    "en": "Retrieving knowledge excerpts",
    "ja": "資料の抜粋を検索",
    "ko": "지식 발췌 검색",
    "es": "Buscando fragmentos de conocimiento"
  },
  "stage.supplement": {
    "zh": "收到补充",
    "en": "Additional input received",
    "ja": "追加入力を受信",
    "ko": "추가 입력 수신",
    "es": "Información adicional recibida"
  },
  "stage.routing": {
    "zh": "智能选模",
    "en": "Smart model selection",
    "ja": "モデルの自動選択",
    "ko": "스마트 모델 선택",
    "es": "Selección inteligente de modelo"
  },
  "stage.imageCheck": {
    "zh": "核对图片结果",
    "en": "Checking image result",
    "ja": "画像の結果を確認",
    "ko": "이미지 결과 확인",
    "es": "Verificando el resultado de imagen"
  },
  "workspaceRequired": {
    "zh": "此操作需要明确的工作目录。",
    "en": "This operation needs an explicit working directory.",
    "ja": "この操作には作業フォルダが必要です。",
    "ko": "이 작업에는 작업 폴더가 필요합니다.",
    "es": "Esta operación necesita una carpeta de trabajo."
  },
  "operationIdentityConflict": {
    "zh": "这次调用的内容已改变，未执行。请核对原请求和回执。",
    "en": "This call changed. Check the original request and receipt. No new action ran.",
    "ja": "呼び出し内容が変更されました。元の要求と記録を確認してください。追加の操作は実行していません。",
    "ko": "호출 내용이 변경되었습니다. 이전 요청과 기록을 확인하세요. 추가 작업을 실행하지 않았습니다.",
    "es": "La llamada cambió. Comprueba la solicitud y el comprobante originales. No se ejecutó otra acción."
  },
  "operationReplay": {
    "zh": "复用同一次调用的执行记录；当前效果仍需核对。",
    "en": "Reusing the receipt for this invocation; its current effects still need checking.",
    "ja": "同じ呼び出しの記録を再利用します。現在の結果は要確認です。",
    "ko": "같은 호출의 기록을 재사용합니다. 현재 결과는 확인이 필요합니다.",
    "es": "Se reutiliza el registro de esta llamada; sus efectos actuales aún deben comprobarse."
  },
  "operationUncertain": {
    "zh": "此操作已有结果不明的执行记录。请检查实际效果；为避免重复副作用，本次未自动重试。",
    "en": "This operation has an uncertain prior result. Check its effects; it was not retried to avoid duplicate changes.",
    "ja": "前回の結果が不明です。重複操作を避けるため再試行していません。結果を確認してください。",
    "ko": "이전 결과가 불확실합니다. 중복 변경을 막기 위해 재시도하지 않았습니다. 실제 결과를 확인해 주세요.",
    "es": "El resultado anterior es incierto. Comprueba sus efectos; no se reintentó para evitar cambios duplicados."
  },
  "voiceGuild": {
    "zh": "只能在服务器的文字频道里让我加入语音（DM 里没有语音频道的概念）。",
    "en": "Ask me to join from a server text channel; direct messages have no voice channel.",
    "ja": "サーバーのテキストチャンネルから音声参加を依頼してください。",
    "ko": "서버의 텍스트 채널에서 음성 참여를 요청해 주세요.",
    "es": "Pídeme que entre desde un canal de texto del servidor."
  },
  "voiceGateway": {
    "zh": "登入 Discord Gateway 失败：{error}",
    "en": "Could not connect to Discord Gateway: {error}",
    "ja": "Discord Gateway に接続できません: {error}",
    "ko": "Discord Gateway 연결 실패: {error}",
    "es": "No se pudo conectar con Discord Gateway: {error}"
  },
  "voiceServer": {
    "zh": "找不到这个服务器：{error}",
    "en": "Server unavailable: {error}",
    "ja": "サーバーを利用できません: {error}",
    "ko": "서버를 사용할 수 없습니다: {error}",
    "es": "Servidor no disponible: {error}"
  },
  "voiceMember": {
    "zh": "我在这个服务器里找不到你的成员资料。",
    "en": "I could not find your membership in this server.",
    "ja": "このサーバーのメンバー情報が見つかりません。",
    "ko": "이 서버에서 회원 정보를 찾지 못했습니다.",
    "es": "No encontré tu información de miembro en este servidor."
  },
  "voiceFirst": {
    "zh": "你得先进一个语音频道，我才能跟着进去。",
    "en": "Join a voice channel first so I can follow.",
    "ja": "先に音声チャンネルに参加してください。",
    "ko": "먼저 음성 채널에 참여해 주세요.",
    "es": "Entra primero en un canal de voz para que pueda seguirte."
  },
  "voiceAlready": {
    "zh": "我已经在这个语音频道里了。说话就行。",
    "en": "I am already in this voice channel. You can speak now.",
    "ja": "すでにこの音声チャンネルにいます。話しかけてください。",
    "ko": "이미 이 음성 채널에 있습니다. 말씀해 주세요.",
    "es": "Ya estoy en este canal de voz. Puedes hablar."
  },
  "voiceFailed": {
    "zh": "加入语音频道失败：{error}",
    "en": "Could not join the voice channel: {error}",
    "ja": "音声チャンネルへの参加に失敗しました: {error}",
    "ko": "음성 채널 참여 실패: {error}",
    "es": "No pude entrar al canal de voz: {error}"
  },
  "voiceJoined": {
    "zh": "已加入 #{name}。说话时叫我的名字，或继续上一段对话即可。",
    "en": "Joined #{name}. Say my name when speaking, or continue our conversation.",
    "ja": "#{name} に参加しました。名前を呼ぶか、会話を続けてください。",
    "ko": "#{name}에 참여했습니다. 이름을 부르거나 대화를 이어 주세요.",
    "es": "Entré en #{name}. Di mi nombre al hablar o continúa nuestra conversación."
  },
  "voiceNone": {
    "zh": "没有要离开的语音频道。",
    "en": "There is no voice channel to leave.",
    "ja": "退出する音声チャンネルはありません。",
    "ko": "나갈 음성 채널이 없습니다.",
    "es": "No hay un canal de voz del que salir."
  },
  "voiceAbsent": {
    "zh": "我不在语音频道里。",
    "en": "I am not in a voice channel.",
    "ja": "音声チャンネルに参加していません。",
    "ko": "음성 채널에 참여하고 있지 않습니다.",
    "es": "No estoy en un canal de voz."
  },
  "voiceLeft": {
    "zh": "已离开语音频道。",
    "en": "Left the voice channel.",
    "ja": "音声チャンネルを退出しました。",
    "ko": "음성 채널에서 나왔습니다.",
    "es": "Salí del canal de voz."
  },
  "stage.handoff": {
    "zh": "交接记录",
    "en": "Handoff record",
    "ja": "引き継ぎ記録",
    "ko": "인계 기록",
    "es": "Registro de traspaso"
  },
  "stage.save": {
    "zh": "保存回答",
    "en": "Saving answer",
    "ja": "回答を保存",
    "ko": "답변 저장",
    "es": "Guardando respuesta"
  },
  "stage.member": {
    "zh": "成员执行",
    "en": "Member execution",
    "ja": "メンバーの実行",
    "ko": "멤버 실행",
    "es": "Ejecución del miembro"
  },
  "stage.teamBudget": {
    "zh": "团队预算被父预算封顶",
    "en": "Team budget limited by parent run",
    "ja": "親実行によるチーム予算制限",
    "ko": "상위 실행의 팀 예산 제한",
    "es": "Presupuesto del equipo limitado por la ejecución principal"
  },
  "output.degraded": {
    "zh": "摘要模型不可用，已使用抽取式摘要；后续轮次会自动重试。",
    "en": "The summary model is unavailable. An extractive summary is in use; later turns will retry.",
    "ja": "要約モデルを利用できないため抽出型要約を使っています。後で再試行します。",
    "ko": "요약 모델을 사용할 수 없어 추출 요약을 사용합니다. 이후 다시 시도합니다.",
    "es": "El modelo de resumen no está disponible. Se usa un resumen extractivo; se reintentará después."
  },
  "output.restored": {
    "zh": "摘要模型恢复可用，已用完整摘要替换抽取式摘要。",
    "en": "The summary model recovered; the extractive summary was replaced.",
    "ja": "要約モデルが復旧し、要約を置き換えました。",
    "ko": "요약 모델이 복구되어 추출 요약을 교체했습니다.",
    "es": "El modelo de resumen se recuperó y reemplazó el resumen extractivo."
  },
  "output.aborted": {
    "zh": "已中止。",
    "en": "Stopped.",
    "ja": "停止しました。",
    "ko": "중지되었습니다.",
    "es": "Detenido."
  },
  "output.condensed": {
    "zh": "早期工具输出已压缩以继续本轮。",
    "en": "Earlier tool outputs were condensed to continue this turn.",
    "ja": "このターンを続けるため以前のツール出力を圧縮しました。",
    "ko": "이번 실행을 계속하기 위해 이전 도구 출력을 압축했습니다.",
    "es": "Se condensaron las salidas anteriores de herramientas para continuar."
  },
  "output.format": {
    "zh": "处理返回文字、引用与消息格式",
    "en": "Processing text, citations and message formatting",
    "ja": "本文・引用・書式を整理",
    "ko": "본문, 인용 및 서식 처리",
    "es": "Procesando texto, citas y formato"
  },
  "output.formatted": {
    "zh": "回答格式与引用整理完成",
    "en": "Answer formatting and citations ready",
    "ja": "回答の書式と引用を整理しました",
    "ko": "답변 서식과 인용 정리 완료",
    "es": "Formato y citas de la respuesta listos"
  },
  "stage.ocr": {
    "zh": "OCR 交叉核对",
    "en": "OCR cross-check",
    "ja": "OCR照合",
    "ko": "OCR 교차 확인",
    "es": "Verificación OCR"
  },
  "stage.reference": {
    "zh": "分析参考图",
    "en": "Analyzing reference image",
    "ja": "参照画像を分析",
    "ko": "참조 이미지 분석",
    "es": "Analizando imagen de referencia"
  },
  "output.compactStart": {
    "zh": "正在压缩最早的 {count} 条消息。",
    "en": "Condensing the earliest {count} messages.",
    "ja": "最初の {count} 件を圧縮しています。",
    "ko": "이전 메시지 {count}개를 압축합니다.",
    "es": "Condensando los primeros {count} mensajes."
  },
  "output.compactFailure": {
    "zh": "摘要连续失败 {count} 次，本轮保留原始历史。",
    "en": "Summary failed {count} times; this turn retains the original history.",
    "ja": "要約が {count} 回失敗したため、元の履歴を保持します。",
    "ko": "요약이 {count}회 실패하여 원본 기록을 유지합니다.",
    "es": "El resumen falló {count} veces; se conserva el historial original."
  },
  "output.compactDone": {
    "zh": "已将 {count} 条消息压成一张话题卡。",
    "en": "Condensed {count} messages into a topic card.",
    "ja": "{count} 件のメッセージを話題カードに要約しました。",
    "ko": "메시지 {count}개를 주제 카드로 요약했습니다.",
    "es": "Se condensaron {count} mensajes en una tarjeta temática."
  },
  "output.budget": {
    "zh": "本轮达到运行预算：{reason}（已用 {limitText}）；模型请求 {calls} 次，输入 {tokens} token，工具 {tools} 次。",
    "en": "Runtime budget reached: {reason} (used {limitText}); {calls} model requests, {tokens} input tokens, {tools} tool calls.",
    "ja": "実行予算に到達: {reason}（使用量 {limitText}）。モデル {calls} 回、入力 {tokens} トークン、ツール {tools} 回。",
    "ko": "실행 예산 도달: {reason} (사용량 {limitText}). 모델 {calls}회, 입력 {tokens}토큰, 도구 {tools}회.",
    "es": "Límite alcanzado: {reason} (usado {limitText}); {calls} solicitudes, {tokens} tokens de entrada, {tools} llamadas a herramientas."
  },
  "stage.summary": {
    "zh": "第 {round} 轮 · 公开推理摘要",
    "en": "Round {round} · Public reasoning summary",
    "ja": "第 {round} 回 · 公開推論要約",
    "ko": "{round}회 · 공개 추론 요약",
    "es": "Ronda {round} · Resumen público del razonamiento"
  },
  "output.waiting": {
    "zh": "等待服务返回",
    "en": "Waiting for the service",
    "ja": "サービスの応答を待機中",
    "ko": "서비스 응답 대기 중",
    "es": "Esperando al servicio"
  },
  "output.receiving": {
    "zh": "正在接收模型输出",
    "en": "Receiving model output",
    "ja": "モデルの出力を受信中",
    "ko": "모델 출력 수신 중",
    "es": "Recibiendo la salida del modelo"
  },
  "output.incomplete": {
    "zh": "未取得完整响应",
    "en": "No complete response received",
    "ja": "完全な応答を取得できませんでした",
    "ko": "완전한 응답을 받지 못했습니다",
    "es": "No se recibió una respuesta completa"
  },
  "output.retrying": {
    "zh": "模型服务出错，马上重试",
    "en": "The model service failed; trying again",
    "ja": "モデルサービスでエラーが発生したため、再試行します",
    "ko": "모델 서비스에 오류가 발생하여 다시 시도합니다",
    "es": "El servicio del modelo falló; se intentará de nuevo"
  },
  "output.modelCompleted": {
    "zh": "模型返回完成 · 收到 {characters} 个字符 · {tools} 个工具请求待执行 · 返回模型：{model}",
    "en": "Model response complete · {characters} characters · {tools} pending tool calls · Reported model: {model}",
    "ja": "モデル応答完了 · {characters} 文字 · 未実行のツール {tools} 件 · 応答モデル: {model}",
    "ko": "모델 응답 완료 · {characters}자 · 대기 도구 {tools}개 · 응답 모델: {model}",
    "es": "Respuesta completa · {characters} caracteres · {tools} herramientas pendientes · Modelo informado: {model}"
  },
  "output.modelInterrupted": {
    "zh": "响应未完整结束 · 收到 {characters} 个字符 · {tools} 个工具请求待执行 · 返回模型：{model}",
    "en": "Response incomplete · {characters} characters · {tools} pending tool calls · Reported model: {model}",
    "ja": "応答未完了 · {characters} 文字 · 未実行のツール {tools} 件 · 応答モデル: {model}",
    "ko": "응답 미완료 · {characters}자 · 대기 도구 {tools}개 · 응답 모델: {model}",
    "es": "Respuesta incompleta · {characters} caracteres · {tools} herramientas pendientes · Modelo informado: {model}"
  },
  "output.modelSimulated": {
    "zh": "模拟返回 · 收到 {characters} 个字符 · {tools} 个工具请求待执行 · 返回模型：{model}",
    "en": "Simulated response · {characters} characters · {tools} pending tool calls · Reported model: {model}",
    "ja": "模擬応答 · {characters} 文字 · 未実行のツール {tools} 件 · 応答モデル: {model}",
    "ko": "모의 응답 · {characters}자 · 대기 도구 {tools}개 · 응답 모델: {model}",
    "es": "Respuesta simulada · {characters} caracteres · {tools} herramientas pendientes · Modelo informado: {model}"
  },
  "output.saving": {
    "zh": "写入对话记录",
    "en": "Writing conversation history",
    "ja": "会話履歴を保存中",
    "ko": "대화 기록 저장 중",
    "es": "Guardando el historial"
  },
  "output.saved": {
    "zh": "回答与引用已保存，可交付界面",
    "en": "Answer and citations saved, ready for display",
    "ja": "回答と引用を保存しました。表示できます",
    "ko": "답변과 인용이 저장되어 표시할 수 있습니다",
    "es": "Respuesta y citas guardadas, listas para mostrar"
  },
  "output.teamBudget": {
    "zh": "团队计划 {minutes} 分钟 / {tokens} token，受当前运行预算限制为约 {cappedMinutes} 分钟 / {cappedTokens} token。",
    "en": "Team plan: {minutes} minutes / {tokens} tokens; current run caps it at about {cappedMinutes} minutes / {cappedTokens} tokens.",
    "ja": "チーム計画: {minutes} 分 / {tokens} トークン。現在の実行予算で約 {cappedMinutes} 分 / {cappedTokens} トークンに制限されます。",
    "ko": "팀 계획: {minutes}분 / {tokens}토큰. 현재 실행 예산으로 약 {cappedMinutes}분 / {cappedTokens}토큰으로 제한됩니다.",
    "es": "Plan del equipo: {minutes} minutos / {tokens} tokens; límite actual: unos {cappedMinutes} minutos / {cappedTokens} tokens."
  },
  "output.imageSaved": {
    "zh": "已保存图片 · 请求模型：{requestedModel} · 返回模型：{model} · 请求质量：{quality} · 返回质量：{reportedQuality}",
    "en": "Image saved · Requested model: {requestedModel} · Reported model: {model} · Requested quality: {quality} · Reported quality: {reportedQuality}",
    "ja": "画像を保存済み · 要求モデル: {requestedModel} · 応答モデル: {model} · 要求品質: {quality} · 応答品質: {reportedQuality}",
    "ko": "이미지 저장됨 · 요청 모델: {requestedModel} · 응답 모델: {model} · 요청 품질: {quality} · 응답 품질: {reportedQuality}",
    "es": "Imagen guardada · Modelo solicitado: {requestedModel} · Informado: {model} · Calidad solicitada: {quality} · Informada: {reportedQuality}"
  },
  "output.imageQuality": {
    "zh": "请求质量：{quality} · 返回质量：{reportedQuality}",
    "en": "Requested quality: {quality} · Reported quality: {reportedQuality}",
    "ja": "要求品質: {quality} · 応答品質: {reportedQuality}",
    "ko": "요청 품질: {quality} · 응답 품질: {reportedQuality}",
    "es": "Calidad solicitada: {quality} · Informada: {reportedQuality}"
  },
  "output.imageUnchecked": {
    "zh": "核对未完成，已生成图片保留",
    "en": "Review incomplete; generated images preserved",
    "ja": "確認は未完了です。生成画像は保持されます",
    "ko": "검토 미완료. 생성된 이미지는 보존되었습니다",
    "es": "Revisión incompleta; se conservan las imágenes generadas"
  },
  "output.vision": {
    "zh": "原图 {width} × {height} · 精度 {detail}；图片准备完成不等于已验证理解正确",
    "en": "Original {width} × {height} · Detail: {detail}; preparation does not verify visual understanding",
    "ja": "元画像 {width} × {height} · 詳細度: {detail}。準備完了は視覚理解の検証を意味しません",
    "ko": "원본 {width} × {height} · 정밀도: {detail}. 준비 완료는 시각 이해 검증을 의미하지 않습니다",
    "es": "Original {width} × {height} · Detalle: {detail}; preparar la imagen no verifica su comprensión"
  },
  "output.visionCropped": {
    "zh": "原图 {width} × {height} · 使用指定裁切区域 · 精度 {detail}；图片准备完成不等于已验证理解正确",
    "en": "Original {width} × {height} · Requested crop applied · Detail: {detail}; preparation does not verify visual understanding",
    "ja": "元画像 {width} × {height} · 指定領域で切り抜き · 詳細度: {detail}。準備完了は視覚理解の検証を意味しません",
    "ko": "원본 {width} × {height} · 지정 영역 자르기 적용 · 정밀도: {detail}. 준비 완료는 시각 이해 검증을 의미하지 않습니다",
    "es": "Original {width} × {height} · Recorte aplicado · Detalle: {detail}; preparar la imagen no verifica su comprensión"
  },
  "output.ocr": {
    "zh": "提取 {characters} 字符；OCR 置信度 {confidence}，不代表视觉理解准确率",
    "en": "Extracted {characters} characters; OCR confidence {confidence} does not measure visual understanding",
    "ja": "{characters} 文字を抽出。OCR 信頼度 {confidence} は視覚理解の精度ではありません",
    "ko": "{characters}자 추출. OCR 신뢰도 {confidence}는 시각 이해 정확도가 아닙니다",
    "es": "{characters} caracteres extraídos; la confianza OCR {confidence} no mide la comprensión visual"
  },
  "output.ocrEmpty": {
    "zh": "未提取到可用文字",
    "en": "No usable text extracted",
    "ja": "利用可能な文字を抽出できませんでした",
    "ko": "사용 가능한 텍스트를 추출하지 못했습니다",
    "es": "No se extrajo texto utilizable"
  },
  "value.unreported": {
    "zh": "服务未报告",
    "en": "Not reported",
    "ja": "報告なし",
    "ko": "보고되지 않음",
    "es": "No informado"
  },
  "stage.model": {
    "zh": "模型请求",
    "en": "Model request",
    "ja": "モデルリクエスト",
    "ko": "모델 요청",
    "es": "Solicitud al modelo"
  },
  "stage.verifyModel": {
    "zh": "核验模型请求",
    "en": "Verification model request",
    "ja": "検証モデルリクエスト",
    "ko": "검증 모델 요청",
    "es": "Solicitud de verificación"
  },
  "stage.simulated": {
    "zh": "模拟响应",
    "en": "Simulated response",
    "ja": "模擬応答",
    "ko": "모의 응답",
    "es": "Respuesta simulada"
  },
  "output.routing": {
    "zh": "{tier} · {model} · {reason}",
    "en": "{tier} · {model} · {reason}",
    "ja": "{tier} · {model} · {reason}",
    "ko": "{tier} · {model} · {reason}",
    "es": "{tier} · {model} · {reason}"
  },
  "value.routing_light": {
    "zh": "轻",
    "en": "Light",
    "ja": "軽量",
    "ko": "가벼움",
    "es": "Ligero"
  },
  "value.routing_standard": {
    "zh": "标准",
    "en": "Standard",
    "ja": "標準",
    "ko": "표준",
    "es": "Estándar"
  },
  "value.routing_strong": {
    "zh": "强",
    "en": "Strong",
    "ja": "高性能",
    "ko": "고성능",
    "es": "Potente"
  },
  "value.routing_high_risk": {
    "zh": "高风险任务",
    "en": "High-risk task",
    "ja": "高リスクのタスク",
    "ko": "고위험 작업",
    "es": "Tarea de alto riesgo"
  },
  "value.routing_deep_research": {
    "zh": "深入研究",
    "en": "In-depth research",
    "ja": "詳細調査",
    "ko": "심층 조사",
    "es": "Investigación profunda"
  },
  "value.routing_task_shape": {
    "zh": "任务要求",
    "en": "Task requirements",
    "ja": "タスク要件",
    "ko": "작업 요구 사항",
    "es": "Requisitos de la tarea"
  },
  "value.routing_simple": {
    "zh": "简单任务",
    "en": "Simple task",
    "ja": "簡単なタスク",
    "ko": "간단한 작업",
    "es": "Tarea sencilla"
  },
  "value.routing_ambiguous": {
    "zh": "默认标准档",
    "en": "Standard fallback",
    "ja": "標準にフォールバック",
    "ko": "표준으로 대체",
    "es": "Nivel estándar por defecto"
  },
  "value.routing_judgment": {
    "zh": "任务判断",
    "en": "Task assessment",
    "ja": "タスク判定",
    "ko": "작업 판단",
    "es": "Evaluación de tarea"
  },
  "value.routing_requested_escalation": {
    "zh": "模型请求升档",
    "en": "Model requested escalation",
    "ja": "モデルが昇格を要求",
    "ko": "모델의 상향 요청",
    "es": "Escalado solicitado por el modelo"
  },
  "value.routing_repeated_failure": {
    "zh": "重复失败",
    "en": "Repeated failures",
    "ja": "失敗の繰り返し",
    "ko": "반복 실패",
    "es": "Fallos repetidos"
  },
  "value.routing_tool_rounds": {
    "zh": "工具轮次增加",
    "en": "Additional tool rounds",
    "ja": "ツール実行回数の増加",
    "ko": "도구 실행 횟수 증가",
    "es": "Más rondas de herramientas"
  },
  "value.routing_side_effect": {
    "zh": "有副作用的操作",
    "en": "Action with side effects",
    "ja": "副作用のある操作",
    "ko": "부수 효과가 있는 작업",
    "es": "Acción con efectos secundarios"
  },
  "value.routing_fixed_selection": {
    "zh": "固定模型",
    "en": "Fixed model",
    "ja": "固定モデル",
    "ko": "고정 모델",
    "es": "Modelo fijo"
  },
  "value.routing_default_model": {
    "zh": "默认模型",
    "en": "Default model",
    "ja": "既定のモデル",
    "ko": "기본 모델",
    "es": "Modelo predeterminado"
  },
  "value.budget_deadline": {
    "zh": "时间上限",
    "en": "Time limit",
    "ja": "時間上限",
    "ko": "시간 제한",
    "es": "Límite de tiempo"
  },
  "value.budget_input_tokens": {
    "zh": "输入 token 上限",
    "en": "Input token limit",
    "ja": "入力トークン上限",
    "ko": "입력 토큰 제한",
    "es": "Límite de tokens de entrada"
  },
  "value.budget_tool_calls": {
    "zh": "工具调用上限",
    "en": "Tool call limit",
    "ja": "ツール呼び出し上限",
    "ko": "도구 호출 제한",
    "es": "Límite de llamadas a herramientas"
  },
  // Only in the saved records of versions before 2026-12-26.
  "stage.risk": {
    "zh": "按高风险处理",
    "en": "Handled as high risk",
    "ja": "高リスクとして対応",
    "ko": "고위험으로 처리",
    "es": "Se trata como de alto riesgo"
  },
  "output.riskTopic": {
    "zh": "这个话题前面已经是高风险，换话题前一直沿用",
    "en": "This topic was already high risk, and stays so until the topic changes",
    "ja": "この話題はすでに高リスクのため、話題が変わるまで引き継ぎます",
    "ko": "이 주제는 이미 고위험이므로 주제가 바뀔 때까지 유지합니다",
    "es": "Este tema ya era de alto riesgo y lo sigue siendo hasta que cambie el tema"
  },
  "output.riskMessage": {
    "zh": "从这条消息看，答错的后果会比较严重",
    "en": "From this message, a wrong answer could have serious consequences",
    "ja": "このメッセージから、誤答の影響が大きいと判断しました",
    "ko": "이 메시지로 볼 때 틀린 답의 결과가 심각할 수 있습니다",
    "es": "Según este mensaje, una respuesta errónea podría tener consecuencias graves"
  },
  "output.riskTask": {
    "zh": "处理过程中发现，答错的后果会比较严重",
    "en": "While working, a wrong answer turned out to have serious consequences",
    "ja": "作業中に、誤答の影響が大きいと分かりました",
    "ko": "작업 중 틀린 답의 결과가 심각할 수 있음을 확인했습니다",
    "es": "Durante el trabajo se vio que una respuesta errónea tendría consecuencias graves"
  },
  "output.riskSupplement": {
    "zh": "你补充的内容让这个任务变成高风险",
    "en": "What you added makes this task high risk",
    "ja": "追加された内容により高リスクになりました",
    "ko": "추가한 내용으로 고위험이 되었습니다",
    "es": "Lo que añadiste hace que esta tarea sea de alto riesgo"
  },
  "output.riskCheck": {
    "zh": "交付前核对时发现，答错的后果会比较严重",
    "en": "The check before delivery found that a wrong answer could have serious consequences",
    "ja": "提出前の確認で、誤答の影響が大きいと分かりました",
    "ko": "전달 전 확인에서 틀린 답의 결과가 심각할 수 있음을 발견했습니다",
    "es": "La comprobación previa a la entrega vio que una respuesta errónea podría tener consecuencias graves"
  },
  "value.budget_total_tokens": {
    "zh": "输入与输出 token 上限",
    "en": "Input and output token limit",
    "ja": "入力と出力トークンの上限",
    "ko": "입력·출력 토큰 제한",
    "es": "Límite de tokens de entrada y salida"
  },
  "stopReason.REPEATED_TOOL_FAILURE": {
    "zh": "工具连续几轮失败",
    "en": "tools failed several rounds in a row",
    "ja": "ツールが数ラウンド続けて失敗",
    "ko": "도구가 여러 라운드 연속 실패",
    "es": "las herramientas fallaron varias rondas seguidas"
  },
  "stopReason.REPEATED_DEVICE_FAILURE": {
    "zh": "设备操作连续失败",
    "en": "device actions kept failing",
    "ja": "デバイス操作が続けて失敗",
    "ko": "기기 작업이 계속 실패",
    "es": "las acciones en el dispositivo fallaron repetidamente"
  },
  "stopReason.NO_PROGRESS": {
    "zh": "连续几轮没有新进展",
    "en": "several rounds brought nothing new",
    "ja": "数ラウンド続けて進展なし",
    "ko": "여러 라운드 동안 새로운 진전 없음",
    "es": "varias rondas sin avances"
  },
  "stopReason.DEADLINE_EXCEEDED": {
    "zh": "已到时间上限",
    "en": "the time limit was reached",
    "ja": "時間上限に到達",
    "ko": "시간 제한 도달",
    "es": "se alcanzó el límite de tiempo"
  },
  "stopReason.ROUND_LIMIT": {
    "zh": "已达轮数上限",
    "en": "the round limit was reached",
    "ja": "ラウンド上限に到達",
    "ko": "라운드 제한 도달",
    "es": "se alcanzó el límite de rondas"
  },
  "stopReason.TASK_EVALUATION_LIMIT": {
    "zh": "任务评估次数已用完",
    "en": "the task evaluation updates were used up",
    "ja": "タスク評価の回数を使い切りました",
    "ko": "작업 평가 횟수 소진",
    "es": "se agotaron las evaluaciones de la tarea"
  },
  "stopReason.GOAL_CHECK_LIMIT": {
    "zh": "核对次数已用完",
    "en": "the checks for this turn were used up",
    "ja": "確認回数を使い切りました",
    "ko": "확인 횟수 소진",
    "es": "se agotaron las verificaciones de este turno"
  },
  "stopReason.GOAL_CHECK_TOOLS": {
    "zh": "核对时出现了不该有的工具调用",
    "en": "the check tried to call a tool",
    "ja": "確認中にツール呼び出しが発生",
    "ko": "확인 중 도구 호출 발생",
    "es": "la verificación intentó usar una herramienta"
  },
  "stopReason.UNEXPECTED_HOSTED_CALL": {
    "zh": "模型在不该搜索的时候发起了搜索",
    "en": "the model started a search where none was allowed",
    "ja": "許可されていない検索が開始されました",
    "ko": "허용되지 않은 검색이 시작됨",
    "es": "el modelo inició una búsqueda no permitida"
  },
  "stopReason.MISSING_TOOL_EVIDENCE": {
    "zh": "需要的工具没有成功执行",
    "en": "a required tool did not succeed",
    "ja": "必要なツールが成功していません",
    "ko": "필요한 도구가 성공하지 못함",
    "es": "una herramienta necesaria no tuvo éxito"
  },
  "stopReason.TOKEN_LIMIT": {
    "zh": "已达 token 上限",
    "en": "the token limit was reached",
    "ja": "トークン上限に到達",
    "ko": "토큰 제한 도달",
    "es": "se alcanzó el límite de tokens"
  },
  "stopReason.BUDGET_EXHAUSTED": {
    "zh": "运行预算已用完",
    "en": "the run budget was used up",
    "ja": "実行予算を使い切りました",
    "ko": "실행 예산 소진",
    "es": "se agotó el presupuesto de ejecución"
  },
  "stopReason.CANCELLED": {
    "zh": "已取消",
    "en": "cancelled",
    "ja": "キャンセル",
    "ko": "취소됨",
    "es": "cancelado"
  },
  "stopReason.LOOP_STOPPED": {
    "zh": "运行被中止",
    "en": "the run was stopped",
    "ja": "実行が停止されました",
    "ko": "실행이 중지됨",
    "es": "la ejecución se detuvo"
  }
};
// Why a turn stopped, in words. The stop reply used to carry the internal code ("本轮已停止（REPEATED_TOOL_FAILURE）");
// a code this table does not know is shown as it is, so nothing is ever hidden.
export function stopReasonText(code, locale = 'en') {
  const id = 'stopReason.' + code;
  return Object.hasOwn(RUNTIME_MESSAGES, id) ? runtimeMessage(id, locale) : String(code || '');
}
export function runtimeMessage(id, locale = 'en', params = {}) {
  const row = RUNTIME_MESSAGES[id];
  const text = row?.[normalizeLocale(locale)] || row?.en || id;
  params = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, value && typeof value === 'object' && typeof value.messageId === 'string' ? runtimeMessage(value.messageId, locale, value.params || {}) : value]));
  return text.replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(params, key) ? String(params[key]) : match);
}
const legacyOutputs = {
  'stage.model':['output.waiting','output.receiving','output.modelCompleted','output.modelInterrupted','output.modelSimulated','output.incomplete','output.retrying'],
  'stage.verifyModel':['output.waiting','output.receiving','output.modelCompleted','output.modelInterrupted','output.incomplete','output.retrying'],
  'stage.simulated':['output.modelSimulated'], 'stage.save':['output.saving','output.saved'],
  'stage.vision':['output.vision','output.visionCropped'], 'stage.ocr':['output.ocr','output.ocrEmpty'],
  'stage.teamBudget':['output.teamBudget'], 'stage.routing':['output.routing'],
  'stage.imageCheck':['output.imageUnchecked'],
  'stage.compact':['output.compactStart','output.compactFailure','output.compactDone','output.aborted'],
  'stage.degraded':['output.degraded'], 'stage.restored':['output.restored'],
  'stage.condense':['output.condensed'], 'stage.format':['output.format','output.formatted'],
  'stage.budget':['output.budget'],
};
const escapePattern = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function legacyMessage(text, ids) {
  if (typeof text !== 'string' || text.length > 12000) return null;
  for (const id of ids) for (const template of Object.values(RUNTIME_MESSAGES[id] || {})) {
    const names = [...template.matchAll(/\{(\w+)\}/g)].map(match=>match[1]);
    const pattern = template.split(/\{\w+\}/g).map(escapePattern).join('([\\s\\S]*?)');
    const match = new RegExp('^'+pattern+'$').exec(text);
    if (!match) continue;
    return {id, params:Object.fromEntries(names.map((name,index)=>{
      const value=match[index+1];
      const label=Object.entries(RUNTIME_MESSAGES).find(([key,row])=>key.startsWith('value.') && Object.values(row).includes(value));
      return [name,label ? {messageId:label[0]} : value];
    }))};
  }
  return null;
}
export function executionMessage(event) {
  if (event?.kind !== 'pipeline') return event;
  // Compatibility with frozen v1 sync and saved pre-ID records. Match only
  // known authored stages/outputs; summaries, handoffs and supplements stay opaque.
  const stageIds = Object.keys(RUNTIME_MESSAGES).filter(id=>id.startsWith('stage.'));
  let entry = event.messageId ? null : legacyMessage(event.name, stageIds);
  let actorName = event.actorName;
  if (!event.messageId && !entry && typeof event.name === 'string') {
    const parts = event.name.split(' · ');
    for (let index=1; index<parts.length; index++) {
      entry=legacyMessage(parts.slice(index).join(' · '),stageIds);
      if (entry) { actorName=parts.slice(0,index).join(' · '); break; }
    }
  }
  const id = event.messageId || entry?.id;
  const outputIds = legacyOutputs[id] || (['image','image_edit','native_image_generation'].includes(event.name) ? ['output.imageSaved','output.imageQuality'] : []);
  const output = event.outputMessageId ? null : legacyMessage(event.output, outputIds);
  return { ...event, ...(actorName ? {actorName} : {}), ...(entry ? { messageId: entry.id, messageParams: entry.params } : {}), ...(output ? { outputMessageId: output.id, outputMessageParams: output.params } : {}) };
}

export function runtimeStageName(stage, locale) {
  const value = executionMessage({ ...stage, kind: 'pipeline' });
  const name = value?.messageId && RUNTIME_MESSAGES[value.messageId] ? runtimeMessage(value.messageId, locale, value.messageParams) : stage?.name || '';
  return value?.actorName ? `${value.actorName} · ${name}` : name;
}

export function runtimeStageOutput(stage, locale) {
  const value = executionMessage({ ...stage, kind: 'pipeline' });
  return value?.outputMessageId && RUNTIME_MESSAGES[value.outputMessageId] ? runtimeMessage(value.outputMessageId, locale, value.outputMessageParams) : stage?.output || '';
}

// Saved completion summaries predate interface-language changes. Translate
// catalog-authored fragments only; the model's explanation remains opaque.
export function runtimeCompletionText(receipt, locale) {
  const text=String(receipt?.summary || '');
  const explanation=receipt?.task?.explanation?.slice(0,240);
  const suffix=explanation && text.endsWith(' · '+explanation) ? ' · '+explanation : '';
  const authored=suffix ? text.slice(0,-suffix.length) : text;
  const language=normalizeLocale(locale);
  return authored.split(' · ').map(fragment=>{
    const row=Object.values(RUNTIME_MESSAGES).find(value=>Object.values(value).includes(fragment));
    return row?.[language] || fragment;
  }).join(' · ')+suffix;
}
