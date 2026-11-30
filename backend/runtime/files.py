import errno
import hmac
import json
import os
import stat
import uuid

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

ROOT = os.open("/data", os.O_RDONLY | os.O_DIRECTORY)
TOKEN = "Bearer " + os.environ["FILE_TOKEN"]
LIMIT = int(os.environ.get("FILE_MAX_BYTES", "67108864"))
PRIVATE = {"paper.yml", "paper-global.yml"}


def parts_for(path):
    parts = path.split("/") if path else []
    for part in parts:
        if part in ("", ".", "..") or "\\" in part or any(ord(c) < 32 for c in part):
            raise ValueError("Invalid relative path")
        if part.casefold() in PRIVATE or part.startswith(".azcloud-upload-"):
            raise PermissionError()
    return parts


def open_directory(parts):
    directory = os.dup(ROOT)
    try:
        for part in parts:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        return directory
    except BaseException:
        os.close(directory)
        raise


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(30)
        super().setup()

    def log_message(self, *_):
        pass

    def reply(self, status, payload=None):
        data = json.dumps(payload).encode() if payload is not None else b""
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, code, message):
        self.reply(status, {"code": code, "message": message})

    def get_entry(self, directory, name):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") if not stat.S_ISDIR(os.fstat(fd).st_mode) else Directory(fd) as source:
            info = os.fstat(fd)
            if stat.S_ISDIR(info.st_mode):
                entries = []
                for entry in sorted(os.listdir(fd)):
                    try:
                        parts_for(entry)
                        item = os.stat(entry, dir_fd=fd, follow_symlinks=False)
                    except (FileNotFoundError, PermissionError, ValueError):
                        continue
                    if stat.S_ISDIR(item.st_mode) or (stat.S_ISREG(item.st_mode) and item.st_nlink == 1):
                        entries.append({"name": entry, "type": "directory" if stat.S_ISDIR(item.st_mode) else "file", "size": item.st_size})
                self.reply(200, {"type": "directory", "entries": entries})
                return
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise PermissionError()
            if info.st_size > LIMIT:
                self.error(413, "file_too_large", "File exceeds the download limit")
                return
            contents = source.read(LIMIT + 1)
            if len(contents) > LIMIT:
                self.error(413, "file_too_large", "File exceeds the download limit")
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(contents)))
            self.end_headers()
            self.wfile.write(contents)

    def upload(self, directory, name):
        length = int(self.headers.get("Content-Length", "-1"))
        if length < 0:
            raise ValueError("Content-Length is required")
        if length > LIMIT:
            self.error(413, "file_too_large", "File exceeds the upload limit")
            return
        try:
            current = os.stat(name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            mode = 0o644
        else:
            if stat.S_ISDIR(current.st_mode):
                raise IsADirectoryError(errno.EISDIR, "Upload target is a directory")
            if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1:
                raise PermissionError()
            mode = current.st_mode & 0o777
        temporary = ".azcloud-upload-" + uuid.uuid4().hex
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as dest:
                remaining = length
                while remaining:
                    chunk = self.rfile.read(min(remaining, 65536))
                    if not chunk:
                        raise ValueError("Upload ended before completion")
                    dest.write(chunk)
                    remaining -= len(chunk)
                dest.flush()
                os.fchmod(dest.fileno(), mode)
                os.fsync(dest.fileno())
            os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            try:
                os.unlink(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass
        self.reply(204)

    def handle_file(self):
        auth = self.headers.get("Authorization", "")
        if not hmac.compare_digest(auth.encode(), TOKEN.encode()):
            self.error(403, "forbidden", "Invalid file service authorization")
            return
        try:
            parts = parts_for(parse_qs(urlsplit(self.path).query, keep_blank_values=True).get("path", [""])[0])
            if not parts and self.command != "GET":
                raise ValueError("File path is required")
            directory = open_directory(parts[:-1])
            try:
                name = parts[-1] if parts else "."
                if self.command == "GET":
                    self.get_entry(directory, name)
                elif self.command == "PUT":
                    self.upload(directory, name)
                else:
                    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                    if stat.S_ISDIR(info.st_mode):
                        os.rmdir(name, dir_fd=directory)
                    elif stat.S_ISREG(info.st_mode):
                        os.unlink(name, dir_fd=directory)
                    else:
                        raise PermissionError()
                    self.reply(204)
            finally:
                os.close(directory)
        except ValueError:
            self.error(400, "invalid_path", "Invalid path or upload")
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except OSError as error:
            if isinstance(error, PermissionError) or error.errno == errno.ELOOP:
                self.error(403, "forbidden_path", "Path is not accessible")
            elif error.errno in (errno.ENOENT, errno.ENOTDIR):
                self.error(404, "not_found", "Path not found")
            elif error.errno in (errno.EISDIR, errno.ENOTEMPTY):
                self.error(409, "file_conflict", "Path conflicts with a directory")
            else:
                self.error(500, "file_error", "File operation failed")

    do_GET = do_PUT = do_DELETE = handle_file


class Directory:
    def __init__(self, fd):
        self.fd = fd

    def __enter__(self):
        return self

    def __exit__(self, *_):
        os.close(self.fd)


ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
