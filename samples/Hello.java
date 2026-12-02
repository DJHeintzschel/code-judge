/**
 * A tiny example class used to try out Code Judge.
 */
public class Hello {
    /** Builds the greeting for the given name. */
    static String greet(String name) {
        return "Hello, " + name + "!";
    }

    public static void main(String[] args) {
        String block = """
            not a // comment
            """;
        char slash = '/';
        System.out.println(greet("world"));
        System.out.println(block.trim() + slash);
    }
}
