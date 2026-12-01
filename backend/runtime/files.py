import ctypes
import errno
import hmac
import json
import os
import shutil
import stat
import uuid

from contextlib import suppress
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


def entry_info(directory, name):
    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode) and not (stat.S_ISREG(info.st_mode) and info.st_nlink == 1):
        raise PermissionError()
    return info


def rename_without_replacing(source, name, destination, target, is_directory):
    # Linux supports atomic no-replace renames on local filesystems. Some NFS
    # servers require a normal rename onto an exclusively reserved name.
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(source, os.fsencode(name), destination, os.fsencode(target), 1) == 0:
        return
    error = ctypes.get_errno()
    if error not in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
        raise OSError(error, os.strerror(error))

    if is_directory:
        os.mkdir(target, dir_fd=destination)
        reserved = os.stat(target, dir_fd=destination, follow_symlinks=False)
    else:
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=destination)
        with os.fdopen(fd, "wb"):
            reserved = os.fstat(fd)
    try:
        os.rename(name, target, src_dir_fd=source, dst_dir_fd=destination)
    except OSError:
        # A failed NFS rename may already have taken effect on the server.
        # Clean up only the empty placeholder that we created.
        with suppress(OSError):
            current = os.stat(target, dir_fd=destination, follow_symlinks=False)
            if os.path.samestat(reserved, current):
                (os.rmdir if is_directory else os.unlink)(target, dir_fd=destination)
        raise


def validate_tree(directory, name):
    info = entry_info(directory, name)
    if stat.S_ISDIR(info.st_mode):
        with Directory(os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)) as child:
            for entry in os.listdir(child):
                parts_for(entry)
                validate_tree(child, entry)
    return info


def remove_tree(directory, name, recursive, *, staging=False):
    info = entry_info(directory, name)
    if not stat.S_ISDIR(info.st_mode):
        os.unlink(name, dir_fd=directory)
        return
    if recursive:
        with Directory(os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)) as child:
            for entry in os.listdir(child):
                if not staging:
                    parts_for(entry)
                remove_tree(child, entry, True, staging=staging)
    os.rmdir(name, dir_fd=directory)


def copy_tree(source, name, destination, target):
    info = entry_info(source, name)
    if stat.S_ISDIR(info.st_mode):
        os.mkdir(target, mode=0o755, dir_fd=destination)
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        with Directory(os.open(name, flags, dir_fd=source)) as source_child:
            with Directory(os.open(target, flags, dir_fd=destination)) as target_child:
                for entry in os.listdir(source_child):
                    parts_for(entry)
                    copy_tree(source_child, entry, target_child, entry)
        return
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
    with os.fdopen(fd, "rb") as input_file:
        actual = os.fstat(fd)
        if not stat.S_ISREG(actual.st_mode) or actual.st_nlink != 1:
            raise PermissionError()
        output = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=destination)
        with os.fdopen(output, "wb") as output_file:
            shutil.copyfileobj(input_file, output_file, length=65536)
            os.fchmod(output, actual.st_mode & 0o777)


def transfer_entry(directory, name, source_parts, destination_parts, action):
    if not destination_parts:
        raise ValueError("Destination path is required")
    if destination_parts[:len(source_parts)] == source_parts:
        raise ValueError("Destination cannot be the source or a descendant")

    info = entry_info(directory, name)
    is_directory = stat.S_ISDIR(info.st_mode)
    target = destination_parts[-1]
    with Directory(open_directory(destination_parts[:-1])) as destination:
        if action == "move":
            validate_tree(directory, name)
            rename_without_replacing(directory, name, destination, target, is_directory)
            return

        temporary = ".azcloud-upload-" + uuid.uuid4().hex
        os.mkdir(temporary, mode=0o700, dir_fd=destination)
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            with Directory(os.open(temporary, flags, dir_fd=destination)) as staging:
                copy_tree(directory, name, staging, "entry")
                rename_without_replacing(staging, "entry", destination, target, is_directory)
        finally:
            remove_tree(destination, temporary, True, staging=True)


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
            # Stream the file in chunks so concurrent downloads do not hold whole files in memory.
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(info.st_size))
            self.end_headers()
            remaining = info.st_size
            while remaining:
                chunk = source.read(min(remaining, 65536))
                if not chunk:
                    # The file shrank. Close the connection so the client sees a short body.
                    self.close_connection = True
                    return
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def upload(self, directory, name, *, exclusive=False):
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
            if exclusive:
                raise FileExistsError(errno.EEXIST, "Plugin already exists")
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
            if exclusive:
                os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            else:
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
            query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
            parts = parts_for(query.get("path", [""])[0])
            if not parts and self.command != "GET":
                raise ValueError("File path is required")
            directory = open_directory(parts[:-1])
            try:
                name = parts[-1] if parts else "."
                if self.command == "GET":
                    self.get_entry(directory, name)
                elif self.command == "POST":
                    action = query.get("action", ["mkdir"])[0]
                    if action == "install-plugin":
                        if len(parts) != 1 or not name.endswith(".jar"):
                            raise ValueError("Invalid plugin name")
                        try:
                            os.mkdir("plugins", mode=0o755, dir_fd=directory)
                        except FileExistsError:
                            pass
                        plugins = os.open("plugins", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                        try:
                            self.upload(plugins, name, exclusive=True)
                        finally:
                            os.close(plugins)
                        return
                    if action == "mkdir":
                        os.mkdir(name, mode=0o755, dir_fd=directory)
                    elif action in ("copy", "move"):
                        destination = parts_for(query.get("destination", [""])[0])
                        transfer_entry(directory, name, parts, destination, action)
                    else:
                        raise ValueError("Unknown file action")
                    self.reply(204)
                elif self.command == "PUT":
                    self.upload(directory, name)
                else:
                    recursive = query.get("recursive", ["false"])[0] == "true"
                    if recursive:
                        validate_tree(directory, name)
                    remove_tree(directory, name, recursive)
                    self.reply(204)
            finally:
                os.close(directory)
        except ValueError:
            self.error(400, "invalid_path", "Invalid path or file operation")
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except OSError as error:
            if isinstance(error, PermissionError) or error.errno == errno.ELOOP:
                self.error(403, "forbidden_path", "Path is not accessible")
            elif error.errno in (errno.ENOENT, errno.ENOTDIR):
                self.error(404, "not_found", "Path not found")
            elif error.errno == errno.EEXIST:
                self.error(409, "path_exists", "A file or directory with that name already exists")
            elif error.errno == errno.ENAMETOOLONG:
                self.error(400, "invalid_path", "Path is too long")
            elif error.errno in (errno.EISDIR, errno.ENOTEMPTY):
                self.error(409, "file_conflict", "Path conflicts with a directory")
            else:
                self.error(500, "file_error", "File operation failed")

    do_GET = do_POST = do_PUT = do_DELETE = handle_file


class Directory:
    def __init__(self, fd):
        self.fd = fd

    def __enter__(self):
        return self.fd

    def __exit__(self, *_):
        os.close(self.fd)


ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
