use serde_json::Value;

const SIZE: usize = 64;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Image {
    Logo,
    Black,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cell {
    pub color: String,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Board {
    pub generation: u64,
    pub cells: Vec<Cell>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoardError {
    Generation,
    Coordinates,
    Color,
    Sequence,
    Logo,
}

impl Board {
    pub fn new(image: Image, generation: u64) -> Result<Self, BoardError> {
        if generation > MAX_SAFE_INTEGER {
            return Err(BoardError::Generation);
        }
        let logo: Vec<String> =
            serde_json::from_str(include_str!("logo.json")).map_err(|_| BoardError::Logo)?;
        if logo.len() != SIZE
            || logo.iter().any(|row| {
                row.len() != SIZE * 6
                    || !row
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
        {
            return Err(BoardError::Logo);
        }
        let cells = (0..SIZE * SIZE)
            .map(|index| Cell {
                color: match image {
                    Image::Black => "#000000".to_owned(),
                    Image::Logo => {
                        let start = (index % SIZE) * 6;
                        format!("#{}", &logo[index / SIZE][start..start + 6])
                    }
                },
                seq: 0,
            })
            .collect();
        Ok(Self { generation, cells })
    }

    pub fn reset(&mut self, image: Image) -> Result<(), BoardError> {
        let generation = self
            .generation
            .checked_add(1)
            .ok_or(BoardError::Generation)?;
        *self = Self::new(image, generation)?;
        Ok(())
    }

    pub fn paint(
        &mut self,
        generation: u64,
        x: usize,
        y: usize,
        color: &str,
        seq: u64,
    ) -> Result<(), BoardError> {
        if generation != self.generation {
            return Err(BoardError::Generation);
        }
        if x >= SIZE || y >= SIZE {
            return Err(BoardError::Coordinates);
        }
        if color.len() != 7
            || !color.starts_with('#')
            || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
        {
            return Err(BoardError::Color);
        }
        if seq == 0 || seq > MAX_SAFE_INTEGER {
            return Err(BoardError::Sequence);
        }
        let cell = &mut self.cells[y * SIZE + x];
        if seq > cell.seq {
            *cell = Cell {
                color: color.to_ascii_lowercase(),
                seq,
            };
        }
        Ok(())
    }

    pub fn snapshot(&self) -> Value {
        serde_json::json!({
            "generation": self.generation,
            "cells": self.cells.iter().map(|cell| serde_json::json!({
                "color": cell.color,
                "seq": cell.seq
            })).collect::<Vec<_>>()
        })
    }
}
