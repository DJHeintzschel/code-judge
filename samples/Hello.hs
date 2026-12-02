{-# LANGUAGE ScopedTypeVariables #-}
-- | A tiny example module used to try out Code Judge.
module Main where

import Data.Char (toUpper)

-- | Shout a greeting.
greet :: String -> String
greet name = map toUpper ("hello, " ++ name ++ "!")

{- Pipe a value into a function.
   The arrow is an operator, not a comment. -}
(-->) :: a -> (a -> b) -> b
x --> f = f x

main :: IO ()
main = do
  let name' = "world"
  putStrLn (name' --> greet)
  print (length "{- not a comment -}")
