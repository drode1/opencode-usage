#!/usr/bin/env python3
import json
import os
import re
import sys
import tempfile
import tomllib

SEMVER = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")


def fail(message):
    raise SystemExit(f"Ошибка: {message}")


def safe_path(root, relative):
    if not isinstance(relative, str) or not relative:
        fail("путь должен быть непустой строкой")
    root = os.path.abspath(root)
    path = os.path.abspath(os.path.join(root, relative))
    if os.path.commonpath((root, path)) != root:
        fail(f"путь выходит за пределы репозитория: {relative}")
    return path


def load(path, root):
    try:
        with open(path, encoding="utf-8") as handle:
            if path.endswith(".toml"):
                return tomllib.loads(handle.read())
            return json.load(handle)
    except FileNotFoundError:
        fail(f"отсутствует файл {os.path.relpath(path, root)}")
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, tomllib.TOMLDecodeError) as exc:
        fail(f"некорректный файл {os.path.relpath(path, root)}: {exc}")


def parts(field):
    tokens = []
    for match in re.finditer(r'\[(?:"([^"]*)"|\'([^\']*)\'|(\d+))\]|([^\.\[\]]+)', field):
        double_quoted, single_quoted, index, name = match.groups()
        if index is not None:
            tokens.append(int(index))
        elif double_quoted is not None:
            tokens.append(double_quoted)
        elif single_quoted is not None:
            tokens.append(single_quoted)
        else:
            tokens.append(name)
    if not tokens:
        fail(f"пустой field path: {field}")
    return tokens


def get(document, field):
    value = document
    for part in parts(field):
        value = value[part]
    return value


def put(document, field, value):
    tokens = parts(field)
    parent = document
    for part in tokens[:-1]:
        parent = parent[part]
    parent[tokens[-1]] = value


def read_config(root, config_path):
    config = load(config_path, root)
    if not isinstance(config, dict) or not isinstance(config.get("files"), list):
        fail(".version-bump.json должен содержать массив files")
    version = config.get("version")
    if not isinstance(version, str) or not SEMVER.fullmatch(version):
        fail(".version-bump.json содержит некорректную X.Y.Z version")
    artifacts = config.get("artifacts", [])
    if not isinstance(artifacts, list) or any(not isinstance(path, str) or not path for path in artifacts):
        fail("artifacts должен быть массивом непустых путей")
    for path in artifacts:
        safe_path(root, path)
    return config, version


def manifest_updates(root, config):
    root_abs = os.path.abspath(root)
    documents = {}
    updates = []
    for item in config["files"]:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not isinstance(item.get("field"), str):
            fail("каждая запись files требует строковые path и field")
        path = safe_path(root_abs, item["path"])
        if path not in documents:
            documents[path] = load(path, root_abs)
        document = documents[path]
        try:
            value = get(document, item["field"])
        except (KeyError, IndexError, TypeError) as exc:
            fail(f"{item['path']} не содержит поле {item['field']}: {exc}")
        if not isinstance(value, str) or not SEMVER.fullmatch(value):
            fail(f"{item['path']} не содержит X.Y.Z в поле {item['field']}")
        updates.append((path, item["path"], document, item["field"], value))
    return updates


def validate(root, config_path, tag):
    config, version = read_config(root, config_path)
    for _, relative, _, field, value in manifest_updates(root, config):
        if value != version:
            fail(f"версия {relative}.{field} ({value}) отличается от {version}")
    if tag:
        expected = f"v{version}"
        if tag != expected:
            fail(f"тег {tag} должен иметь единый формат {expected}")
    print(f"Проверка версий пройдена: v{version}")


def detect_indent(path):
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                stripped = line.lstrip(" \t")
                if stripped and stripped != line:
                    return line[: len(line) - len(stripped)]
    except OSError:
        pass
    return "  "


def write_json(path, document):
    fd, temporary = tempfile.mkstemp(prefix=".version-", dir=os.path.dirname(path), text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(document, handle, ensure_ascii=False, indent=detect_indent(path))
            handle.write("\n")
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def updated_toml(path, root, document, field, target):
    if field != "version":
        fail(f"{os.path.relpath(path, root)}: для TOML поддерживается только поле version")
    with open(path, encoding="utf-8", newline="") as handle:
        text = handle.read()
    pattern = r'''(?m)^([ \t]*version[ \t]*=[ \t]*)(["'])([^"'\r\n]*)(\2)([ \t]*(?:\#[^\r\n]*)?)(?=\r?$)'''
    matches = list(re.finditer(pattern, text))
    if len(matches) != 1:
        fail(f"{os.path.relpath(path, root)}: нельзя безопасно обновить version")
    match = matches[0]
    result = text[: match.start(3)] + target + text[match.end(3) :]
    expected = dict(document)
    expected[field] = target
    try:
        if tomllib.loads(result) != expected:
            fail(f"{os.path.relpath(path, root)}: изменение затрагивает другие поля")
    except tomllib.TOMLDecodeError as exc:
        fail(f"некорректный TOML после обновления: {exc}")
    return result


def write_text(path, text):
    fd, temporary = tempfile.mkstemp(prefix=".version-", dir=os.path.dirname(path), text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def bump(root, config_path, target):
    if not isinstance(target, str) or not SEMVER.fullmatch(target):
        fail(f"версия не соответствует X.Y.Z: {target}")
    config, current = read_config(root, config_path)
    updates = manifest_updates(root, config)
    for _, relative, _, field, value in updates:
        if value != current:
            fail(f"рассинхронизация {relative}.{field}: {value} != {current}")
    toml_updates = {
        path: updated_toml(path, root, document, field, target)
        for path, _, document, field, _ in updates
        if path.endswith(".toml")
    }
    config["version"] = target
    for _, _, document, field, _ in updates:
        put(document, field, target)
    write_json(config_path, config)
    written = set()
    for path, _, document, _, _ in updates:
        if path in written:
            continue
        if path in toml_updates:
            write_text(path, toml_updates[path])
        else:
            write_json(path, document)
        written.add(path)
    print(f"Версия обновлена: {current} -> {target}")


def emit_paths(root, config_path):
    config, _ = read_config(root, config_path)
    paths = [os.path.relpath(config_path, root)]
    paths.extend(item["path"] for item in config["files"])
    paths.extend(config.get("artifacts", []))
    seen = set()
    for path in paths:
        safe_path(root, path)
        if path not in seen:
            sys.stdout.buffer.write(os.fsencode(path) + b"\0")
            seen.add(path)


def main():
    if len(sys.argv) < 4 or sys.argv[1] not in {"bump", "check", "paths", "version", "next-patch"}:
        raise SystemExit("Использование: version-manifest.py bump|check|paths|version|next-patch ROOT CONFIG [VALUE]")
    mode, root, config_path = sys.argv[1:4]
    value = sys.argv[4] if len(sys.argv) > 4 else ""
    config, version = read_config(root, config_path)
    if mode == "bump":
        bump(root, config_path, value)
    elif mode == "check":
        validate(root, config_path, value)
    elif mode == "paths":
        emit_paths(root, config_path)
    elif mode == "version":
        print(version)
    else:
        major, minor, patch = (int(part) for part in version.split("."))
        print(f"{major}.{minor}.{patch + 1}")


if __name__ == "__main__":
    main()
