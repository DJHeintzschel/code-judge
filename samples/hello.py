"""A tiny example module used to try out Code Judge."""


def greet(name: str) -> str:
    """Return the greeting for ``name``."""
    return f"Hello, {name}!"  # a plain f-string


def main() -> None:
    url = "https://example.com/#anchor"
    print(greet("world"))
    print(url)


if __name__ == "__main__":
    main()
