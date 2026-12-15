/**
 * Delivery errors shared by the web console, the pipeline auto-send and the
 * follow-up ladder. Kept in its own module so every layer can throw/catch the
 * same class without importing the server.
 */
export class MailDeliveryUnavailableError extends Error {
  constructor(message = "Mail is not connected.") {
    super(message);
    this.name = "MailDeliveryUnavailableError";
  }
}
