/* A tiny example program used to try out Code Judge. */
#include <stdio.h>

/* Prints a greeting for the given name. */
static void greet(const char *name) {
    printf("Hello, %s! // not a comment\n", name);
}

int main(void) {
    char quote = '"';
    greet("world");
    putchar(quote);
    putchar('\n');
    return 0;
}
