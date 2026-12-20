/**
 * A Compose project name, as Compose itself requires one: lower-case letters, digits, `-` and `_`,
 * starting with a letter or digit. A label that is anything else was not written by Compose.
 */
const COMPOSE_PROJECT = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** A Compose service name: letters, digits, `.`, `_`, `-`, starting with a letter or digit. */
const COMPOSE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const isComposeProject = (value: unknown): value is string => typeof value === 'string' && COMPOSE_PROJECT.test(value);
export const isComposeService = (value: unknown): value is string => typeof value === 'string' && COMPOSE_SERVICE.test(value);
