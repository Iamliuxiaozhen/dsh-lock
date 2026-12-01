/**
 * Host entry of dsh-lock.
 *
 * The Loader mounts this file; the browser half is the `./client` export the
 * package manifest declares.
 *
 * @module dsh-lock
 */

export { apply, inject, name } from './src/host.js'
