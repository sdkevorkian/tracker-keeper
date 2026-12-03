import { IDBObjectStore } from 'fake-indexeddb'

/**
 * Makes the next `times` writes to the named store of any fake IndexedDB fail, as a full disk would.
 * Returns a function that stops failing them early.
 */
export function failWrites(storeName: string, times = 1) {
  const { put, add } = IDBObjectStore.prototype
  let left = times
  const restore = () => {
    IDBObjectStore.prototype.put = put
    IDBObjectStore.prototype.add = add
  }
  const failing = (write: typeof put): typeof put =>
    function (this: IDBObjectStore, ...args) {
      if (this.name === storeName && left > 0) {
        if (--left === 0) restore()
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      }
      return write.apply(this, args)
    }
  IDBObjectStore.prototype.put = failing(put)
  IDBObjectStore.prototype.add = failing(add)
  return restore
}
