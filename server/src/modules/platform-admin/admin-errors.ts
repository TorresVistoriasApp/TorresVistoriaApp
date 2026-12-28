/** Recusa ou falha em que NADA foi alterado. Mensagem segura. `auditCode`: motivo na trilha (iam.admin_operations). */
export class AdminRefusedError extends Error {
  readonly auditCode: string;

  constructor(message: string, auditCode = "refused") {
    super(message);
    this.name = "AdminRefusedError";
    this.auditCode = auditCode;
  }
}

/** O servidor não confirmou o COMMIT: pode ter gravado. */
export class AdminOutcomeUnknownError extends Error {
  constructor() {
    super("A conexão caiu durante a confirmação: não é possível saber se a operação foi gravada. Execute status antes de repetir.");
    this.name = "AdminOutcomeUnknownError";
  }
}
