{
  description = "Portable Code Mode MCP gateway powered by @opencode/codemode";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    let
      mkPackage = pkgs:
        pkgs.stdenvNoCC.mkDerivation {
          pname = "codemode-mcp";
          version = "0.1.0";
          src = self;

          nativeBuildInputs = [ pkgs.makeWrapper ];

          dontBuild = true;

          installPhase = ''
            runHook preInstall
            mkdir -p $out/lib/codemode-mcp $out/bin
            cp dist/cli.js $out/lib/codemode-mcp/cli.js
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/codemode-mcp \
              --add-flags "$out/lib/codemode-mcp/cli.js"
            ln -s $out/bin/codemode-mcp $out/bin/agy-codemode-mcp
            runHook postInstall
          '';

          meta = with pkgs.lib; {
            description = "Portable Code Mode MCP gateway powered by @opencode/codemode";
            homepage = "https://github.com/bigFin/codemode-mcp";
            license = licenses.mit;
            mainProgram = "codemode-mcp";
          };
        };
    in
    flake-utils.lib.eachDefaultSystem
      (system:
        let
          pkgs = import nixpkgs { inherit system; };
          codemode-mcp = mkPackage pkgs;
        in
        {
          formatter = pkgs.nixpkgs-fmt;

          packages = {
            inherit codemode-mcp;
            default = codemode-mcp;
          };

          apps = {
            default = {
              type = "app";
              program = "${codemode-mcp}/bin/codemode-mcp";
              meta.description = "Run the Code Mode MCP gateway";
            };
          };

          checks = {
            cli-smoke = pkgs.runCommand "codemode-mcp-cli-smoke" { } ''
              ${codemode-mcp}/bin/codemode-mcp --version | grep -qx "0.1.0"
              ${codemode-mcp}/bin/agy-codemode-mcp --help | grep -q "codemode-mcp"
              touch $out
            '';
          };

          devShells.default = pkgs.mkShell {
            packages = with pkgs; [
              bun
              nodejs
              typescript
            ];
          };
        }) // {
      overlays.default = final: _prev: {
        codemode-mcp = mkPackage final;
      };
    };
}
