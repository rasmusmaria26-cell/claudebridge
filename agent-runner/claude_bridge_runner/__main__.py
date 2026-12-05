import sys

if len(sys.argv) > 1 and sys.argv[1] == "register":
    from .register_cli import main as register_main

    sys.exit(register_main(sys.argv[2:]))

from .main import main  # noqa: E402

sys.exit(main())
