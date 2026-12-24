#!/usr/bin/env python3
"""Fails unless an OCI archive holds the image Docker has under a name: the same files, and started the same way."""

import json
import subprocess
import sys
import tarfile

SETTINGS = ("Cmd", "Entrypoint", "Env", "Labels", "User", "WorkingDir", "ExposedPorts", "Volumes", "StopSignal")


def described(layers, config):
    return {"layers": layers, **{key: config.get(key) or None for key in SETTINGS}}


def archived(path):
    with tarfile.open(path) as archive:
        def blob(digest):
            return json.load(archive.extractfile("blobs/" + digest.replace(":", "/")))

        index = json.load(archive.extractfile("index.json"))
        while "manifests" in index:
            images = [row for row in index["manifests"]
                      if row.get("annotations", {}).get("vnd.docker.reference.type") != "attestation-manifest"]
            if len(images) != 1:
                raise SystemExit(f"{path} holds {len(images)} images, not one")
            index = blob(images[0]["digest"])
        config = blob(index["config"]["digest"])
    return described(config["rootfs"]["diff_ids"], config["config"])


def main():
    name, path = sys.argv[1:]
    image = json.loads(subprocess.check_output(["docker", "image", "inspect", name]))[0]
    tested, packed = described(image["RootFS"]["Layers"], image["Config"]), archived(path)
    if tested != packed:
        raise SystemExit(f"{path} is not the tested image:\n{json.dumps([tested, packed], indent=1)}")
    print(f"{path} is the tested image ({len(tested['layers'])} layers)")


if __name__ == "__main__":
    main()
