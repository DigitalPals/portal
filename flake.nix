{
  description = "Portal development environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { nixpkgs, flake-utils, ... }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
      in
      {
        # Development tools only. Portal is released as a container image.
        devShells.default = pkgs.mkShell {
          packages = [
            pkgs.rustc
            pkgs.cargo
            pkgs.rustfmt
            pkgs.clippy
            pkgs.cargo-audit
            pkgs.pkg-config
            pkgs.dtach
            pkgs.fish
            pkgs.openssh
            pkgs.util-linux
            pkgs.python3
          ];
        };
      });
}
