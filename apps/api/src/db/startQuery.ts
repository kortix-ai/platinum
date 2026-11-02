/**
 * Send a drizzle query now and keep its one answer.
 *
 * A drizzle query is a lazy thenable that runs again on every `.then()`
 * (drizzle-orm QueryPromise: `then() { return this.execute().then(...) }`).
 * Sent with `.catch()` to pipeline it and then awaited, it ran twice, and the
 * second run went out on its own after the first had answered: a batch meant
 * to be one round trip became one per statement, each paid inside the
 * create's transaction. The executor below calls `.then()` once and at once,
 * so queries started in a row still go out in that order on the connection.
 */
export function startQuery<T>(q: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => { q.then(resolve, reject); });
}
