// Types only. The implementation (starting tasks, replying to requests, node actions) lives elsewhere.
import type { GraphControl } from '../graph/control.js';
import type { HumanResponse } from '../human/uiChannel.js';
import type { NewTaskRequest } from './apiTypes.js';

export interface TaskRunnerApi {
  start(req: NewTaskRequest): Promise<{ taskId: string }>;
  /** Stops a task running in this process; false when it is not running here. */
  cancel(taskId: string): boolean;
  control(taskId: string): GraphControl | null;
  respond(requestId: string, response: HumanResponse): void | Promise<void>;
  /** Ids of the tasks running in this process. */
  running(): string[];
}
