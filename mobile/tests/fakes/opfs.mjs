// An in-memory Origin Private File System for node tests of store/opfs.js: directory and file handles with the
// methods the app uses. Writes go to a swap copy and replace the file on close(), as in Chrome. `quota` (bytes) makes
// close() fail with QuotaExceededError once the stored total would pass it; `writable: false` makes file handles
// lack createWritable (Safari before 26).

function domError(name, message = name) {
  return new DOMException(message, name);
}

class FileHandle {
  constructor(fs, dir, name) {
    this.kind = 'file';
    this.name = name;
    this.fs = fs;
    this.dir = dir;
    if (fs.writable) this.createWritable = this.makeWritable;
  }

  async getFile() {
    const bytes = this.dir.files.get(this.name);
    if (!bytes) throw domError('NotFoundError', `${this.name} is gone`);
    return new File([bytes], this.name);
  }

  async makeWritable() {
    const parts = [];
    let open = true;
    const fs = this.fs, dir = this.dir, name = this.name;
    return {
      async write(data) {
        if (!open) throw domError('InvalidStateError', 'closed');
        const blob = data instanceof Blob ? data : new Blob([data]);
        parts.push(new Uint8Array(await blob.arrayBuffer()));
      },
      async close() {
        if (!open) throw domError('InvalidStateError', 'closed');
        open = false;
        const size = parts.reduce((n, p) => n + p.length, 0);
        const old = dir.files.has(name) ? dir.files.get(name).length : 0;
        if (fs.quota !== null && fs.used() - old + size > fs.quota) throw domError('QuotaExceededError', 'fake quota');
        const all = new Uint8Array(size);
        let at = 0;
        for (const p of parts) {
          all.set(p, at);
          at += p.length;
        }
        dir.files.set(name, all);
        fs.writes += 1;
      },
      async abort() {
        open = false;
      },
    };
  }
}

class DirHandle {
  constructor(fs, name) {
    this.kind = 'directory';
    this.name = name;
    this.fs = fs;
    this.dirs = new Map();
    this.files = new Map();
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    if (this.files.has(name)) throw domError('TypeMismatchError', `${name} is a file`);
    if (!this.dirs.has(name)) {
      if (!create) throw domError('NotFoundError', `no directory ${name}`);
      this.dirs.set(name, new DirHandle(this.fs, name));
    }
    return this.dirs.get(name);
  }

  async getFileHandle(name, { create = false } = {}) {
    if (this.dirs.has(name)) throw domError('TypeMismatchError', `${name} is a directory`);
    if (!this.files.has(name)) {
      if (!create) throw domError('NotFoundError', `no file ${name}`);
      this.files.set(name, new Uint8Array(0));
    }
    return new FileHandle(this.fs, this, name);
  }

  async removeEntry(name, { recursive = false } = {}) {
    if (this.files.delete(name)) return;
    const d = this.dirs.get(name);
    if (!d) throw domError('NotFoundError', `no entry ${name}`);
    if (!recursive && (d.dirs.size || d.files.size)) throw domError('InvalidModificationError', 'not empty');
    this.dirs.delete(name);
  }

  async* entries() {
    for (const [n, d] of this.dirs) yield [n, d];
    for (const n of this.files.keys()) yield [n, new FileHandle(this.fs, this, n)];
  }
}

/** A fresh, empty file system: {getDirectory, root, paths(), used(), evict()}. */
export function createFakeOpfs({ quota = null, writable = true } = {}) {
  const fs = { quota, writable, writes: 0 };
  let root = new DirHandle(fs, '');
  const walk = (dir, prefix, out) => {
    for (const [n, d] of dir.dirs) walk(d, `${prefix}${n}/`, out);
    for (const [n, b] of dir.files) out.set(`${prefix}${n}`, b);
    return out;
  };
  fs.used = () => [...walk(root, '', new Map()).values()].reduce((n, b) => n + b.length, 0);
  return {
    fs,
    getDirectory: async () => root,
    /** Every stored file path, sorted. */
    paths: () => [...walk(root, '', new Map()).keys()].sort(),
    /** The bytes of one file, or undefined. */
    bytes: (path) => walk(root, '', new Map()).get(path),
    /** What a browser eviction does: everything gone. */
    evict: () => {
      root = new DirHandle(fs, '');
    },
  };
}
