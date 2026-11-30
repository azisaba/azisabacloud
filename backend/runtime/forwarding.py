import os
import re
import stat
import sys
import tempfile

import yaml


def update_yaml(directory_path, name, update):
    directory = os.open(directory_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except FileNotFoundError:
            config = {}
        else:
            with os.fdopen(fd) as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError("Invalid configuration file")
                config = yaml.safe_load(source) or {}
        update(config)
        with tempfile.NamedTemporaryFile(mode="w", dir=f"/proc/self/fd/{directory}", delete=False) as dest:
            temporary = os.path.basename(dest.name)
            try:
                yaml.safe_dump(config, dest)
                dest.flush()
                os.fsync(dest.fileno())
                os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
            finally:
                try:
                    os.unlink(temporary, dir_fd=directory)
                except FileNotFoundError:
                    pass
    finally:
        os.close(directory)


def configure():
    version = os.environ["MINECRAFT_VERSION"]
    legacy = re.fullmatch(r"1\.(?:13|14|15|16|17|18)\.\d+", version) is not None
    secret = os.environ["VELOCITY_SECRET"]
    if not secret or "\n" in secret:
        raise ValueError("Invalid Velocity secret")

    def enable_velocity(config):
        if legacy:
            settings = config.setdefault("settings", {}).setdefault("velocity-support", {})
        else:
            settings = config.setdefault("proxies", {}).setdefault("velocity", {})
        settings.update({
            "enabled": True,
            "online-mode": os.environ.get("VELOCITY_ONLINE_MODE", "true") == "true",
            "secret": secret,
        })

    if legacy:
        update_yaml("/data", "paper.yml", enable_velocity)
    else:
        os.makedirs("/data/config", exist_ok=True)
        update_yaml("/data/config", "paper-global.yml", enable_velocity)

    def disable_bungeecord(config):
        config.setdefault("settings", {})["bungeecord"] = False

    update_yaml("/data", "spigot.yml", disable_bungeecord)


if __name__ == "__main__":
    sys.excepthook = lambda *_: print("Paper forwarding configuration failed", file=sys.stderr)
    configure()
