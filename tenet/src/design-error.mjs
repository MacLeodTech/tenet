export class DesignError extends Error {
  constructor(message, line = null) {
    super(message);
    this.name = 'DesignError';
    this.line = line;
  }
}
