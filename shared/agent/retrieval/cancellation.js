import { getRequestNetworkPolicy } from './requestPolicy.js';

const CANCELS = /^(?:取消|停止(?:操作|任务)?|终止|算了|cancel|stop|abort)(?=[\s，,。.!！？?；;:]|$)/iu;

/** What a message tells Melo to do, without quoted text. */
export const instructionOf = text => getRequestNetworkPolicy(text).instruction.trim();

/** The message ends the task before it. Neither its words nor what they authorized carry over. */
export const cancelsTask = text => CANCELS.test(instructionOf(text));
