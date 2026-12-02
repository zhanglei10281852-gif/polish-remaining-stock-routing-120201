// 领域错误类型：CLI / NDJSON 会话据此输出稳定的错误码。

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

/** 事件元组不符合线协议。 */
export class EventFormatError extends DomainError {
  constructor(message, details = {}) {
    super('EVENT_FORMAT', message, details);
    this.name = 'EventFormatError';
  }
}

/** 资料（case.json）结构不合法。 */
export class CaseFormatError extends DomainError {
  constructor(message, details = {}) {
    super('CASE_FORMAT', message, details);
    this.name = 'CaseFormatError';
  }
}

/** 安全联锁未满足（例如机器未实测停稳就允许取料/转序）。 */
export class SafetyError extends DomainError {
  constructor(code, message, details = {}) {
    super(code || 'SAFETY_BLOCKED', message, details);
    this.name = 'SafetyError';
  }
}

/** 状态流转不合法（例如对已在粗件工位的板再次转序）。 */
export class TransitionError extends DomainError {
  constructor(code, message, details = {}) {
    super(code || 'TRANSITION_BLOCKED', message, details);
    this.name = 'TransitionError';
  }
}
