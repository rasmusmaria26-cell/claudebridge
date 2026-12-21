import sys


def entry(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    cmd = argv[0] if argv else ""
    if cmd == "register":
        from .register_cli import main as register_main

        return register_main(argv[1:])
    if cmd == "setup":
        from .setup_cli import main as setup_main

        return setup_main(argv[1:])
    if cmd in ("service", "host", "doctor"):
        from .service_cli import main as service_main

        return service_main(argv)
    if cmd == "run":
        argv = argv[1:]
    from .main import main

    return main(argv)


if __name__ == "__main__":
    sys.exit(entry())
